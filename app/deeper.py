"""Backfill 'Go deeper' bullets that add NEW information beyond what the hosts say.

Stories voiced before the Go deeper card existed have no ``story_audio.deeper``. This re-reads each
story's source article, asks the writer for background the audio did not cover, and drops anything
that merely repeats the spoken script. Nothing is re-voiced, so it costs no TTS time.
"""
from __future__ import annotations

import asyncio
import json
import logging

import httpx

from . import fetcher, llm
from .podcast_dialogue import build_fallback_deeper, build_story_brief, spoken_text_of, validate_deeper
from .summarizer import drop_boilerplate

log = logging.getLogger(__name__)

BATCH = 5
ARTICLE_CHARS = 4000

DEEPER_PROMPT = """You write the "Go deeper" card for a daily news podcast app. Listeners have already heard the hosts' spoken version of each story. The card is for readers who want MORE.

For each story you get: the headline, `spoken` (exactly what the hosts said), `facts`, and `more_facts` (extra article detail).

Return ONLY JSON mapping each story_id to a list of up to 3 bullets: {"<story_id>": [{"label": "...", "text": "..."}]}

RULES
- Every bullet must add NEW information the hosts did NOT say: background, a number, a named detail, or what happens next. Use only `more_facts` and `facts`.
- NEVER repeat, rephrase, or summarize anything in `spoken`. If a bullet could be read aloud as part of the conversation, it is wrong.
- "text" is 12 to 25 words, one plain statement, no questions, no quotation marks, no emojis, no URLs.
- Labels: "Background", "By the numbers", "Between the lines", or "What's next".
- If fewer than 3 facts truly add something new, return fewer bullets, or an empty list. Never invent anything.
- Never use weekdays, dates, "today", "tomorrow", or "yesterday" unless the article states a specific date."""


async def _fetch_articles(urls: list[str], concurrency: int = 6) -> dict[str, str]:
    """Download and extract each unique article once."""
    out: dict[str, str] = {}
    sem = asyncio.Semaphore(concurrency)
    async with fetcher.make_client(timeout=25.0) as client:
        async def one(url: str) -> None:
            async with sem:
                try:
                    resp = await fetcher._get(client, url)
                    art = await asyncio.to_thread(fetcher.extract_article, resp.text, str(resp.url))
                except Exception as exc:  # noqa: BLE001 - one dead link must not stop the rest
                    log.info("Could not read %s: %s", url, exc)
                    return
                text = drop_boilerplate(art.get("text") or "") or ""
                if text:
                    out[url] = text[:ARTICLE_CHARS]

        await asyncio.gather(*(one(u) for u in urls))
    return out


def _ask_writer(cfg, stories: list[dict], client: httpx.Client) -> dict[str, list]:
    """One writer call for a handful of stories; returns {story_id: raw bullets}."""
    models = llm.ai_provider_chain(cfg)
    if not models:
        return {}
    payload = {"stories": stories}
    for model, url, token, provider in models:
        messages = [
            {"role": "system", "content": DEEPER_PROMPT},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
        ]
        try:
            raw = llm.generate_chat_text(
                client, model=model, url=url, token=token, provider=provider, messages=messages,
                temperature=0.4, max_tokens=2200, cli_timeout=90.0,
            )
            data = json.loads(llm.extract_json_text(raw))
        except Exception as exc:  # noqa: BLE001 - try the next provider, then fall back to article facts
            log.warning("Go deeper writer %s (%s) failed: %s", provider, model, exc.__class__.__name__)
            continue
        if isinstance(data, dict) and isinstance(data.get("stories"), dict):
            data = data["stories"]
        if isinstance(data, dict):
            return {str(k): v for k, v in data.items() if isinstance(v, list)}
    return {}


async def backfill_deeper(cfg, store, *, day: str | None = None, voices=None, force: bool = False,
                          fetch_articles=None) -> dict:
    """Give every story of ``day`` real 'Go deeper' bullets. Returns counts for the CLI."""
    day = day or cfg.local_today()
    voices = set(voices or cfg.story_voices or ())
    rows = [r for r in store.select("story_audio", {"date": f"eq.{day}"})
            if (not voices or r.get("voice") in voices) and r.get("url")]
    todo = [r for r in rows if force or not r.get("deeper")]
    stats = {"rows": len(rows), "todo": len(todo), "written": 0, "empty": 0, "no_article": 0}
    if not todo:
        return stats

    articles = await (fetch_articles or _fetch_articles)(sorted({r["url"] for r in todo}))

    # One entry per distinct story: the same story is shared by every voice row.
    groups: dict[tuple, dict] = {}
    for r in todo:
        key = (r["section"], int(r["rank"]), r["url"])
        g = groups.setdefault(key, {"rows": [], "row": r})
        g["rows"].append(r)

    prepared: list[tuple[tuple, dict, str]] = []
    for key, g in groups.items():
        row = g["row"]
        article = articles.get(row["url"], "")
        if not article:
            stats["no_article"] += 1
        brief = build_story_brief({
            "id": f"{row['section']}-{row['rank']}", "section": row["section"], "rank": row["rank"],
            "title": row.get("title") or "", "source": row.get("source") or "",
            "summary": "", "article_text": article,
        })
        prepared.append((key, brief, spoken_text_of(row.get("script") or "")))

    llm_sem = asyncio.Semaphore(max(1, int(getattr(cfg, "agy_concurrency", 4) or 4)))
    raw_by_id: dict[str, list] = {}

    async def run_batch(chunk: list[tuple[tuple, dict, str]]) -> None:
        stories = [{
            "story_id": f"{k[0]}-{k[1]}", "headline": b["headline"], "spoken": spoken,
            "facts": b["facts"], "more_facts": b.get("extra_facts") or [],
        } for k, b, spoken in chunk if b.get("extra_facts") or len(b.get("facts") or []) > 2]
        if not stories:
            return
        async with llm_sem:
            with httpx.Client(timeout=90) as client:
                got = await asyncio.to_thread(_ask_writer, cfg, stories, client)
        raw_by_id.update(got)

    await asyncio.gather(*(run_batch(prepared[i:i + BATCH]) for i in range(0, len(prepared), BATCH)))

    for key, brief, spoken in prepared:
        bullets = validate_deeper(raw_by_id.get(f"{key[0]}-{key[1]}"), spoken) or build_fallback_deeper(brief, spoken)
        if not bullets:
            if force:
                for r in groups[key]["rows"]:
                    if r.get("deeper"):
                        store.update("story_audio", {
                            "date": f"eq.{r['date']}", "section": f"eq.{r['section']}",
                            "rank": f"eq.{r['rank']}", "voice": f"eq.{r['voice']}",
                        }, {"deeper": None})
            stats["empty"] += 1
            continue
        for r in groups[key]["rows"]:
            store.update("story_audio", {
                "date": f"eq.{r['date']}", "section": f"eq.{r['section']}",
                "rank": f"eq.{r['rank']}", "voice": f"eq.{r['voice']}",
            }, {"deeper": bullets})
            stats["written"] += 1
    log.info("Go deeper backfill for %s: %s", day, stats)
    return stats


def describe(stats: dict) -> str:
    return (f"{stats['written']} of {stats['rows']} stories now have real Go deeper bullets "
            f"({stats['empty']} had nothing new to add, {stats['no_article']} article(s) could not be read)")
