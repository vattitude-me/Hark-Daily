"""Multi-provider story topics and section collector.

Collects top stories across configured briefing topics/sections (see :data:`SECTIONS`).
Each section is mapped to its provider and RSS feed. Fetching uses ``feedparser``
and article extraction uses ``trafilatura``, summarized with ``app/summarizer.py``.

Why the topics are configured this way (see :data:`SECTIONS`):
* CBC News provides clean, editorially curated RSS feeds for broad public interest topics:
  Top stories, Politics, Entertainment, Science, and Sports.
* TechCrunch provides specialized industry reporting for AI.
* BetaKit provides Canadian tech ecosystem reporting for Tech.
* To change or re-route any topic, simply update its entry in :data:`SECTIONS`.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .fetcher import Item, enrich_items, fetch_source, make_client
from .summarizer import drop_boilerplate, format_script, get_connector, summarize

log = logging.getLogger(__name__)

# key -> that section's own source: its provider and the provider's feed for
# the category. Order is the reading order. A section moves house by editing
# its entry here; the collector only needs a feed whose order is the editor's
# ranking.
SECTIONS: dict[str, dict] = {
    "top":           {"title": "Top stories",   "provider": "CBC News",      "feed": "https://www.cbc.ca/webfeed/rss/rss-topstories"},
    "markets":       {"title": "Markets",       "provider": "CBC Business",  "feed": "https://www.cbc.ca/webfeed/rss/rss-business"},
    "ai":            {"title": "AI",            "provider": "TechCrunch",    "feed": "https://techcrunch.com/category/artificial-intelligence/feed/"},
    "tech":          {"title": "Tech",          "provider": "BetaKit",       "feed": "https://betakit.com/feed/"},
    "politics":      {"title": "Politics",      "provider": "CBC News",      "feed": "https://www.cbc.ca/webfeed/rss/rss-politics"},
    "entertainment": {"title": "Entertainment", "provider": "CBC News",      "feed": "https://www.cbc.ca/webfeed/rss/rss-arts"},
    "science":       {"title": "Science",       "provider": "ScienceDaily",  "feed": "https://www.sciencedaily.com/rss/top/science.xml",
                      "fallback_provider": "CBC News", "fallback_feed": "https://www.cbc.ca/webfeed/rss/rss-technology"},
    "sports":        {"title": "Sports",        "provider": "CBC News",      "feed": "https://www.cbc.ca/webfeed/rss/rss-sports"},
}

# Regional feeds for United States and India editions.
# AI and Science are shared universally; Tech and Markets are regionalized.
EDITION_FEEDS: dict[str, dict] = {
    # United States
    "top_us":           {"title": "Top stories",          "provider": "NPR News",         "feed": "https://feeds.npr.org/1001/rss.xml",
                         "fallback_provider": "CBS News", "fallback_feed": "https://www.cbsnews.com/latest/rss/main", "edition": "us"},
    "markets_us":       {"title": "Markets",              "provider": "CNBC",             "feed": "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
                         "fallback_provider": "CNBC Finance", "fallback_feed": "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664", "edition": "us"},
    "tech_us":          {"title": "Tech",                 "provider": "The Verge",        "feed": "https://www.theverge.com/rss/index.xml", "edition": "us"},
    "politics_us":      {"title": "Politics",             "provider": "NPR Politics",     "feed": "https://feeds.npr.org/1014/rss.xml", "edition": "us"},
    "entertainment_us": {"title": "Entertainment",        "provider": "Variety",          "feed": "https://variety.com/feed/", "edition": "us"},
    "sports_us":        {"title": "Sports",               "provider": "CBS Sports",       "feed": "https://www.cbssports.com/rss/headlines/", "edition": "us"},

    # India
    "top_in":           {"title": "Top stories",          "provider": "DD News",          "feed": "https://ddindia.co.in/category/india/feed/",
                         "fallback_provider": "DD News",  "fallback_feed": "https://ddindia.co.in/category/top-stories/feed/", "edition": "in"},
    "markets_in":       {"title": "Markets",              "provider": "Economic Times",   "feed": "https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms", "edition": "in"},
    "tech_in":          {"title": "Tech",                 "provider": "ET Tech",          "feed": "https://economictimes.indiatimes.com/tech/rssfeeds/13357270.cms", "edition": "in"},
    "politics_in":      {"title": "Politics",             "provider": "Indian Express",   "feed": "https://indianexpress.com/section/political-pulse/feed/", "edition": "in"},
    "entertainment_in": {"title": "Entertainment",        "provider": "Indian Express",   "feed": "https://indianexpress.com/section/entertainment/feed/", "edition": "in"},
    "sports_in":        {"title": "Cricket & Sports",     "provider": "Indian Express",   "feed": "https://indianexpress.com/section/sports/feed/",
                         "fallback_provider": "The Hindu", "fallback_feed": "https://www.thehindu.com/sport/feeder/default.rss", "edition": "in"},
}

ALL_SECTIONS: dict[str, dict] = {**SECTIONS, **EDITION_FEEDS}

# The 8 canonical sections for each country edition.
# AI and Science are shared universally.
EDITION_SECTIONS: dict[str, list[str]] = {
    "ca": ["top", "markets", "ai", "tech", "politics", "entertainment", "science", "sports"],
    "us": ["top_us", "markets_us", "ai", "tech_us", "politics_us", "entertainment_us", "science", "sports_us"],
    "in": ["top_in", "markets_in", "ai", "tech_in", "politics_in", "entertainment_in", "science", "sports_in"],
}

DEFAULT_SECTIONS = list(EDITION_SECTIONS["ca"])


def base_section(section: str | None) -> str:
    """Return canonical logical category key by stripping regional edition suffixes (_us, _in, _ca)."""
    s = (section or "").strip().lower()
    for suffix in ("_us", "_in", "_ca"):
        if s.endswith(suffix):
            return s[: -len(suffix)]
    return s


def section_region(section: str | None) -> str:
    """Return two-letter edition code ('ca', 'us', 'in') implied by a section key."""
    s = (section or "").strip().lower()
    if s.endswith("_us"):
        return "us"
    if s.endswith("_in"):
        return "in"
    return "ca"


def sections_for_editions(editions: list[str] | str | None) -> list[str]:
    """The unique list of sections needed for one or more editions (e.g. ['ca', 'us'])."""
    if not editions:
        return list(DEFAULT_SECTIONS)
    if isinstance(editions, str):
        editions = [e.strip().lower() for e in editions.split(",") if e.strip()]
    out: list[str] = []
    for ed in editions:
        for s in EDITION_SECTIONS.get(ed, []):
            if s not in out:
                out.append(s)
    return out or list(DEFAULT_SECTIONS)

# The pack has no single provider anymore; this label only fills pack-level
# fields that predate per-section sources.
PROVIDER = "Mixed sources"

MAX_AGE = timedelta(hours=48)
DEFAULT_PER_SECTION = 5
CANDIDATE_POOL = 20


def feed_url(key: str) -> str:
    return ALL_SECTIONS[key]["feed"]


def source_for(key: str) -> dict:
    """The worker's own source dict shape, so the existing fetcher reads the feed unchanged."""
    sec = ALL_SECTIONS[key]
    return {
        "id": 0,
        "name": f"{sec['provider']} · {sec['title']}",
        "url": sec["feed"],
        "section": key,
        "weight": 1.0,
        "kind": "feed",
    }


def fallback_source_for(key: str) -> dict | None:
    """Secondary source dict for a section if its primary feed is short of candidates."""
    section = ALL_SECTIONS.get(key, {})
    if "fallback_feed" not in section:
        return None
    return {
        "id": 0,
        "name": f"{section.get('fallback_provider', section['provider'])} · {section['title']}",
        "url": section["fallback_feed"],
        "section": key,
        "weight": 1.0,
        "kind": "feed",
    }


_PROMO_URL_RE = re.compile(r"/betting/", re.IGNORECASE)
_PROMO_TITLE_RE = re.compile(
    r"(\bpromo\s+code\b|\bbonus\s+bets\b|\bemail\s+press\s+briefing\b|^morning\s+news\s+brief$)",
    re.IGNORECASE,
)


def _is_promo_or_stub(item: Item) -> bool:
    """True for betting promos, newsletter blurbs, or meta roundup stubs."""
    if _PROMO_URL_RE.search(item.url or ""):
        return True
    if _PROMO_TITLE_RE.search((item.title or "").strip()):
        return True
    return False


def top_n(items: list[Item], n: int = DEFAULT_PER_SECTION, max_age: timedelta = MAX_AGE) -> list[Item]:
    """The editor's top ``n``: the feed is already ranked, so keep its order.

    Prioritizes fresh items (newer than max_age), skipping betting promos and
    roundup stubs. If the fresh pool has fewer than ``n`` items, backfills from
    subsequent editorial items in the feed rather than starving the section.
    """
    now = datetime.now(timezone.utc)
    seen: set[str] = set()
    fresh: list[Item] = []
    stale: list[Item] = []
    for item in items:
        if not item.title or not item.url or item.url in seen or "/player/play/" in item.url:
            continue
        if _is_promo_or_stub(item):
            continue
        seen.add(item.url)
        if item.published and (now - item.published) > max_age:
            stale.append(item)
        else:
            fresh.append(item)
    combined = fresh + [it for it in stale if it.url not in {f.url for f in fresh}]
    return combined[:n]


def bare_url(url: str | None) -> str:
    """A link stripped of the parts that differ between two pointers to the same article."""
    return (url or "").split("#")[0].split("?")[0].rstrip("/").lower()


def plain_title(title: str | None) -> str:
    """A headline reduced to its words, for comparing the same story carried by two feeds."""
    return " ".join(re.findall(r"[a-z0-9]+", (title or "").lower()))


_TOPIC_STOP = {
    "the", "and", "for", "with", "from", "that", "this", "into", "over", "after",
    "before", "under", "about", "amid", "says", "said", "will", "could", "would",
    "should", "what", "when", "where", "why", "how", "who", "new", "more", "most",
    "some", "here", "there", "their", "they", "them", "his", "her", "its", "our",
    "has", "have", "had", "was", "were", "are", "been", "being", "can", "may",
    "might", "set", "drop", "hits", "hit", "takes", "take", "gets", "get", "make",
    "makes", "full", "text", "report", "reports", "news", "story", "stories", "ceo",
}


def _subject_tokens(item: Item) -> set[str]:
    """Substantive subject tokens in a headline + summary for intra-section topic clustering."""
    corpus = f"{item.title or ''} {(item.summary or '')[:250]}".lower()
    words = re.findall(r"[a-z0-9]+", corpus)
    out: set[str] = set()
    for w in words:
        if len(w) < 4 or w in _TOPIC_STOP:
            continue
        if w in ("chinese", "china", "beijing"):
            w = "china"
        elif w in ("spying", "espionage"):
            w = "espionage"
        elif len(w) > 4 and w.endswith("s") and not w.endswith("ss"):
            w = w[:-1]
        out.add(w)
    return out


def is_same_story(toks_a: set[str], toks_b: set[str]) -> bool:
    """Whether two items represent the same news event/story across different outlets or feeds."""
    if not toks_a or not toks_b:
        return False
    common = toks_a & toks_b
    shared = len(common)
    if shared >= 3 and (shared / len(toks_a | toks_b) >= 0.35 or shared / min(len(toks_a), len(toks_b)) >= 0.45):
        return True
    return False


def pick_unique(picked: dict[str, list[Item]],
                per_section: int = DEFAULT_PER_SECTION,
                max_same_topic: int = 2,
                exclude_urls: set[str] | None = None,
                exclude_titles: set[str] | None = None) -> dict[str, list[Item]]:
    """Each story is told once, in the first section that carries it.

    A provider can run the same article in more than one feed, or different outlets can report
    the same breaking event across feeds (e.g. BetaKit under Tech and TechCrunch under AI).
    Sections keep their reading order, so the earlier section wins and the later section selects
    its next distinct candidate. Two entries count as the same story when their links or titles
    agree, or when their substantive entity tokens exhibit high semantic overlap (is_same_story).

    When ``exclude_urls`` / ``exclude_titles`` are provided (e.g. prior days' stories), unseen
    candidates are always preferred first and prior-day items are only used as backfill if a
    section runs short. Within a single section, caps stories sharing the same event cluster
    (>= 2 shared substantive subject words) at ``max_same_topic`` whenever distinct stories exist.
    """
    prior_urls = {bare_url(u) for u in (exclude_urls or ()) if u}
    prior_titles = {plain_title(t) for t in (exclude_titles or ()) if t}
    urls: set[str] = set()
    titles: set[str] = set()
    all_chosen_tokens: list[set[str]] = []
    out: dict[str, list[Item]] = {}
    for key, items in picked.items():
        chosen: list[Item] = []
        deferred_cluster: list[Item] = []
        deferred_prior: list[Item] = []
        chosen_tokens: list[set[str]] = []

        def _try_accept(item: Item, *, allow_cluster: bool, allow_prior: bool) -> bool:
            url, title = bare_url(item.url), plain_title(item.title)
            if url in urls or (title and title in titles):
                return False
            is_prior = (url in prior_urls) or (bool(title) and title in prior_titles)
            if is_prior and not allow_prior:
                deferred_prior.append(item)
                return False
            toks = _subject_tokens(item)
            if any(is_same_story(toks, prev) for prev in all_chosen_tokens):
                return False
            if not allow_cluster and sum(1 for prev in chosen_tokens if len(toks & prev) >= 2) >= max_same_topic:
                deferred_cluster.append(item)
                return False
            urls.add(url)
            if title:
                titles.add(title)
            chosen.append(item)
            chosen_tokens.append(toks)
            all_chosen_tokens.append(toks)
            return True

        for item in items:
            _try_accept(item, allow_cluster=False, allow_prior=False)
            if len(chosen) == per_section:
                break
        # Backfill unseen stories that exceeded the intra-section cluster cap
        for item in deferred_cluster:
            if len(chosen) >= per_section:
                break
            _try_accept(item, allow_cluster=True, allow_prior=False)
        # Only backfill prior-day stories if unseen candidates ran completely short
        for item in deferred_prior:
            if len(chosen) >= per_section:
                break
            _try_accept(item, allow_cluster=True, allow_prior=True)
        out[key] = chosen
    return out


def body_summary_for(item: Item, max_words: int = 60, title: str = "", rank: int = 1) -> str:
    """The clean body summary for the visual card (no headline, no podcast connector)."""
    headline = (item.title or title or "").strip()
    connector = get_connector(rank)
    head_words = len(headline.split())
    conn_words = len(connector.split())
    body_budget = max(25, max_words - head_words - conn_words)

    body = drop_boilerplate(item.text) or item.summary or item.title
    return summarize(body, fallback=item.summary or item.title, max_words=body_budget, title=headline)


def script_for(item: Item, max_words: int = 60, title: str = "", rank: int = 1) -> str:
    """The spoken broadcast script: [Headline] + [Podcast Banter Filler] + [Body Summary]."""
    headline = (item.title or title or "").strip()
    connector = get_connector(rank)
    summary = body_summary_for(item, max_words=max_words, title=headline, rank=rank)
    return format_script(headline, summary, rank=rank, connector=connector)


async def collect_section(
    client,
    key: str,
    limit: int = DEFAULT_PER_SECTION,
    exclude_urls: set[str] | None = None,
    exclude_titles: set[str] | None = None,
) -> list[Item]:
    items: list[Item] = []
    sec = ALL_SECTIONS.get(key, {})
    provider = sec.get("provider", key)
    try:
        items = await fetch_source(client, source_for(key))
    except Exception as e:
        log.warning("%s · %s primary source failed: %s", provider, key, e)

    fallback = fallback_source_for(key)
    prior_urls = {bare_url(u) for u in (exclude_urls or ()) if u}
    prior_titles = {plain_title(t) for t in (exclude_titles or ()) if t}
    now = datetime.now(timezone.utc)
    fresh_count = sum(
        1 for it in items
        if it.title and it.url and "/player/play/" not in it.url and not _is_promo_or_stub(it)
        and (not it.published or (now - it.published) <= MAX_AGE)
        and bare_url(it.url) not in prior_urls
        and plain_title(it.title) not in prior_titles
    )
    if fallback and fresh_count < min(limit, 8):
        try:
            extra = await fetch_source(client, fallback)
            items = items + extra
        except Exception as e:
            log.warning("%s · %s fallback source failed: %s", provider, key, e)

    return top_n(items, limit)


async def collect(
    limit: int = DEFAULT_PER_SECTION,
    sections: list[str] | None = None,
    exclude_urls: set[str] | None = None,
    exclude_titles: set[str] | None = None,
) -> dict[str, list[Item]]:
    """Top ``limit`` stories for each section. One bad feed never sinks the rest."""
    keys = [k for k in (sections or DEFAULT_SECTIONS) if k in ALL_SECTIONS]
    async with make_client() as client:
        results = await asyncio.gather(
            *(collect_section(client, k, limit, exclude_urls=exclude_urls, exclude_titles=exclude_titles) for k in keys),
            return_exceptions=True,
        )
    out: dict[str, list[Item]] = {}
    for key, res in zip(keys, results):
        if isinstance(res, Exception):  # noqa: BLE001 — report, keep going
            provider = ALL_SECTIONS.get(key, {}).get("provider", key)
            log.warning("%s · %s failed: %s", provider, key, res)
            out[key] = []
        else:
            out[key] = res
    return out


async def build_pack(per_section: int = DEFAULT_PER_SECTION, sections: list[str] | None = None,
                     edition: str | list[str] | None = None, max_words: int = 60,
                     exclude_urls: set[str] | None = None,
                     exclude_titles: set[str] | None = None) -> list[dict]:
    """The day's story pack: every section's top stories as ready-to-voice scripts.

    A story carried by two feeds is told once, under the earlier section, and that section's next
    candidate takes its place. Prior-day URLs/titles passed via ``exclude_urls`` / ``exclude_titles``
    are deprioritized so listeners hear fresh stories each morning.
    """
    if not sections and edition:
        sections = sections_for_editions(edition)
    keys = [k for k in (sections or DEFAULT_SECTIONS) if k in ALL_SECTIONS]
    # Ask each feed for a deep candidate pool so deduplication across sections never leaves
    # a section short of its requested count.
    candidate_limit = max(CANDIDATE_POOL, per_section * 3)
    collected = await collect(candidate_limit, sections, exclude_urls=exclude_urls, exclude_titles=exclude_titles)
    picked = pick_unique(
        {k: collected.get(k, []) for k in keys},
        per_section,
        exclude_urls=exclude_urls,
        exclude_titles=exclude_titles,
    )
    # Only the stories that made it are read, which also saves the article fetches for the rest.
    await enrich_items([item for items in picked.values() for item in items])
    pack: list[dict] = []
    for key in keys:
        for rank, item in enumerate(picked.get(key, []), 1):
            summary = body_summary_for(item, max_words=max_words, title=item.title, rank=rank)
            article_text = (drop_boilerplate(item.text) or item.summary or item.title or "")[:2500]
            pack.append({
                "id": item.id,
                "section": key,
                "rank": rank,
                "title": item.title,
                "source": item.source_name or PROVIDER,
                "url": item.url,
                "published": item.published.isoformat() if item.published else None,
                "image": item.image,
                "summary": summary,
                "article_text": article_text,
                "script": format_script(item.title, summary, rank=rank),
            })
    return pack


async def _amain(args: argparse.Namespace) -> int:
    sections = args.sections.split(",") if args.sections else None
    pack = await build_pack(per_section=args.per_section, sections=sections, max_words=args.max_words)
    payload = {"date": args.date, "provider": PROVIDER, "stories": pack}
    if args.out:
        args.out.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"wrote {args.out}  ({len(pack)} stories)")
        return 0
    for story in pack:
        print(f"[{story['section']:>2} #{story['rank']}] {story['title']}")
        print(f"        {story['script']}\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Top stories per section, each from its own source, no AI.")
    ap.add_argument("--per-section", type=int, default=DEFAULT_PER_SECTION)
    ap.add_argument("--sections", help="Comma-separated subset (default: all seven)")
    ap.add_argument("--max-words", type=int, default=60, help="Script length per story")
    ap.add_argument("--date", default=datetime.now(timezone.utc).date().isoformat())
    ap.add_argument("--out", type=Path, help="Write the pack as JSON instead of printing it")
    return asyncio.run(_amain(ap.parse_args(argv)))


if __name__ == "__main__":
    raise SystemExit(main())
