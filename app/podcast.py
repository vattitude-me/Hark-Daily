"""Podcast mode: two hosts chat around the day's news.

This module plans, writes, and voices shared banter pieces (``pod_open_*``,
``pod_tease_*``, ``pod_bridge_*``, ``pod_close_*``) and re-exports the text,
prompt, and story-dialogue APIs for callers and tests.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import subprocess
from dataclasses import dataclass

import httpx

from . import llm, topics
from .llm import GEMINI_URL, GROQ_URL, retry_after as _retry_after
from .podcast_dialogue import (
    PURPOSE_PAUSES,
    STORY_DIALOGUE_VERSION,
    VALID_PURPOSES,
    DialogueTurn,
    StoryDialogue,
    _dialogue_cache_path,
    _is_mlx_backend,
    _shared_topic_terms,
    _speaker_index,
    build_story_brief,
    effective_turn_pause,
    fallback_story_dialogue,
    format_dialogue_transcript,
    generate_section_dialogues,
    generate_story_dialogue,
    is_solo_format,
    parse_story_dialogue_payload,
    prefetch_section_turn_audio,
    select_story_format,
    select_story_lead,
    solo_host_index,
    stitch_turn_audio,
    synthesise_story_dialogue,
    topic_modulation_enabled,
    validate_story_dialogue,
    voice_profile_for_turn,
)
from .podcast_prompts import (
    _ANGLE_LENS,
    BRIDGE_TEMPLATES,
    CLOSE_TEMPLATES,
    CLOSE_VARIANTS,
    CLOSER_SPECIAL_TEMPLATES,
    HOST_PERSONAS_BLOCK,
    OPEN_TEMPLATES,
    OPEN_TEMPLATES_CA,
    OPEN_TEMPLATES_IN,
    OPEN_TEMPLATES_US,
    OPEN_VARIANTS,
    SOBER_STORY_FORMAT_KEYS,
    STORY_DIALOGUE_PROMPT,
    STORY_FORMAT_KEYS,
    STORY_FORMATS,
    SYSTEM_PROMPT,
    TEASE_TEMPLATES,
    WEEKEND_REWIND_TEMPLATES,
    _fill,
    _prompt,
    _tone_family,
)
from .podcast_text import (
    _BAD,
    _PROFANITY_PATTERN,
    _TAG,
    _TAG_START,
    ALIEN_BRIDGE_TERMS,
    DANGLING_OPENER_RE,
    HEAVY_SECTIONS,
    MAX_TAGS,
    MAX_TURNS,
    MAX_WORDS,
    SLOP_PATTERNS,
    SOBER_KEYWORDS,
    SOBER_SECTIONS,
    TAGS,
    TONE,
    UNBOUND_CATEGORY_NOUNS,
    Turn,
    _clean,
    _enforce_host_identity,
    _is_redundant_with_headline,
    _split_sentences,
    clean_headline,
    clean_slop,
    extract_headline_lead_entity,
    is_unbound_story_lead,
    sanitize_profanity,
    strip_repetition_stutter,
    strip_speaker_prefix,
    strip_tags,
    strip_temporal_references,
    transcript,
    validate_turns,
)

log = logging.getLogger(__name__)

READY_KEY = "podcast_ready"
_agy_bin = llm.agy_bin  # Test monkeypatch target


def _ai_provider_chain(cfg) -> list[tuple[str, str, str, str]]:
    """Build ordered AI provider chain, honoring test monkeypatches on ``podcast._agy_bin``."""
    return llm.ai_provider_chain(cfg, bin_lookup=_agy_bin)


@dataclass
class Piece:
    key: str
    kind: str                      # open | open_ca | open_us | open_in | tease | bridge | close
    section: str | None = None
    headline: str = ""
    summary: str = ""


@dataclass
class Written:
    turns: list[Turn]
    writer: str = "built-in"


class PodcastIncomplete(Exception):
    """Some pieces could not be published. The brief itself is unaffected."""


def piece_key(kind: str, n: int | str) -> str:
    return f"pod_{kind}_{n}"


def _clip_summary(raw: str, limit: int = 300) -> str:
    cleaned = _clean(raw)
    if len(cleaned) > limit:
        return cleaned[: limit - 3].rsplit(" ", 1)[0] + "..."
    return cleaned


def day_closer_kind(day: str | None) -> tuple[str, str]:
    """Map ISO date weekday to a rotating signature closing segment."""
    if not day:
        return "quick_take", "Connecting the Dots"
    try:
        from datetime import date as _date

        wd = _date.fromisoformat(str(day)).weekday()
    except ValueError:
        return "quick_take", "Connecting the Dots"
    return {
        0: ("watch_week", "3 Things to Watch"),
        1: ("quick_take", "Connecting the Dots"),
        2: ("stat_of_day", "Number of the Day"),
        3: ("quick_take", "Connecting the Dots"),
        4: ("wildcard", "The Bright Spot"),
        5: ("weekend_rewind", "Weekend Rewind"),
        6: ("weekend_rewind", "Weekend Rewind"),
    }.get(wd, ("quick_take", "Connecting the Dots"))


def _is_weekend(day: str | None) -> bool:
    if not day:
        return False
    try:
        from datetime import date as _date

        return _date.fromisoformat(str(day)).weekday() in (5, 6)
    except ValueError:
        return False


def plan_pieces(
    scripts: list[dict],
    *,
    include_teasers: bool = False,
    include_specials: bool = False,
    day: str | None = None,
) -> list[Piece]:
    """The pieces the day needs: variants of open/close plus a bridge (and optional tease/specials) per section."""
    pieces = [Piece(piece_key("open", i + 1), "open") for i in range(OPEN_VARIANTS)]
    top: dict[str, dict] = {}
    for s in scripts:
        sec = s.get("section")
        if sec in topics.ALL_SECTIONS and (sec not in top or s.get("rank", 99) < top[sec].get("rank", 99)):
            top[sec] = s

    for sec, kind in (("top", "open_ca"), ("top_us", "open_us"), ("top_in", "open_in")):
        if sec in top:
            pieces.append(Piece(
                f"pod_{kind}_1", kind, sec,
                _clean(top[sec].get("title", "")), _clean(top[sec].get("summary", ""))[:300],
            ))

    for sec, story in top.items():
        headline = _clean(story.get("title", ""))
        summary = _clip_summary(story.get("summary", ""))
        if include_teasers:
            pieces.append(Piece(piece_key("tease", sec), "tease", sec, headline, summary))
        pieces.append(Piece(piece_key("bridge", sec), "bridge", sec, headline, summary))

    if include_specials:
        closer_kind, closer_label = day_closer_kind(day)
        lead_story = top.get("top") or top.get("top_us") or top.get("top_in") or (scripts[0] if scripts else {})
        pieces.append(Piece(
            "pod_closer_special",
            "closer_special",
            "top",
            _clean(lead_story.get("title", "") or closer_label),
            f"{closer_kind}: {closer_label}",
        ))
        if _is_weekend(day):
            for ed, sec_key in (("ca", "top"), ("us", "top_us"), ("in", "top_in")):
                if sec_key in top:
                    pieces.append(Piece(
                        f"pod_weekend_rewind_{ed}",
                        f"weekend_rewind_{ed}",
                        sec_key,
                        _clean(top[sec_key].get("title", "")),
                        _clip_summary(top[sec_key].get("summary", "")),
                    ))

    pieces += [Piece(piece_key("close", i + 1), "close") for i in range(CLOSE_VARIANTS)]
    return pieces


def template_piece(piece: Piece, hosts: tuple[str, str]) -> Written:
    """Guaranteed fallback. Variants rotate by position so open/close pieces differ."""
    regional = {"open_ca": OPEN_TEMPLATES_CA, "open_us": OPEN_TEMPLATES_US, "open_in": OPEN_TEMPLATES_IN}
    if piece.kind == "open":
        n = int(piece.key.rsplit("_", 1)[1]) - 1
        turns = OPEN_TEMPLATES[n % len(OPEN_TEMPLATES)]
    elif piece.kind in regional:
        turns = regional[piece.kind][0]
    elif piece.kind == "close":
        n = int(piece.key.rsplit("_", 1)[1]) - 1
        turns = CLOSE_TEMPLATES[n % len(CLOSE_TEMPLATES)]
    elif piece.kind == "closer_special":
        spec_kind = (piece.summary.split(":", 1)[0] if piece.summary else "quick_take").strip()
        turns = CLOSER_SPECIAL_TEMPLATES.get(spec_kind, CLOSER_SPECIAL_TEMPLATES["quick_take"])
    elif piece.kind.startswith("weekend_rewind_"):
        ed = piece.kind.rsplit("_", 1)[1]
        turns = WEEKEND_REWIND_TEMPLATES.get(ed, WEEKEND_REWIND_TEMPLATES["ca"])
    elif piece.kind == "tease":
        pool = TEASE_TEMPLATES[_tone_family(piece.section)]
        turns = pool[int(hashlib.sha1(piece.headline.encode()).hexdigest(), 16) % len(pool)]
    else:
        turns = BRIDGE_TEMPLATES[_tone_family(piece.section)]
    return Written(_fill(list(turns), hosts, piece))


def build_fallback_poll(scripts: list[dict], edition: str = "ca") -> dict:
    """Build a crisp 3-option listener poll tied to the edition's lead story."""
    lead_sec = {"ca": "top", "us": "top_us", "in": "top_in"}.get(edition, "top")
    candidates = [s for s in scripts if s.get("section") == lead_sec] or [s for s in scripts if topics.base_section(s.get("section")) == "top"] or scripts
    lead = sorted(candidates, key=lambda s: int(s.get("rank") or 99))[0] if candidates else {}
    title = clean_headline(_clean(lead.get("title") or "today's lead story"))
    short = title if len(title) <= 82 else title[:79].rsplit(" ", 1)[0].rstrip(".,:;!?") + "..."
    return {
        "question": f"What's your take on: {short}?",
        "options": ["Big deal", "Overblown", "Wait & see"],
        "story_section": lead.get("section") or lead_sec,
        "story_rank": int(lead.get("rank") or 1),
    }


def build_fallback_push_teaser(scripts: list[dict], edition: str = "ca") -> str:
    """Build a punchy curiosity-driven push teaser from the edition's top headlines."""
    ed_suffix = "" if edition == "ca" else f"_{edition}"
    top_sec = f"top{ed_suffix}"
    chosen: list[str] = []
    for s in sorted(scripts, key=lambda x: (0 if x.get("section") == top_sec else 1 if x.get("section") in ("ai", f"markets{ed_suffix}", "markets") else 2, int(x.get("rank") or 99))):
        t = clean_headline(_clean(s.get("title") or "")).rstrip(".")
        if t and t not in chosen:
            chosen.append(t if len(t) <= 58 else t[:55].rsplit(" ", 1)[0].rstrip(".,:;!?") + "...")
        if len(chosen) >= 2:
            break
    if len(chosen) >= 2:
        return f"{chosen[0]} — plus {chosen[1]}. Ready to listen."
    if chosen:
        return f"{chosen[0]}, plus the context behind today's top stories."
    return "Today's top headlines are voiced and ready."


def _validate_daily_polls(raw_polls, scripts: list[dict]) -> dict[str, dict]:
    out: dict[str, dict] = {}
    if isinstance(raw_polls, dict):
        for ed in ("ca", "us", "in"):
            item = raw_polls.get(ed)
            if not isinstance(item, dict):
                continue
            q = _clean(strip_tags(str(item.get("question") or "")))[:240]
            opts = [_clean(strip_tags(str(o)))[:60] for o in (item.get("options") or []) if _clean(strip_tags(str(o)))]
            if q and 2 <= len(opts) <= 4 and not _PROFANITY_PATTERN.search(q):
                out[ed] = {
                    "question": q,
                    "options": opts[:3],
                    "story_section": str(item.get("story_section") or ("top" if ed == "ca" else f"top_{ed}"))[:40],
                    "story_rank": int(item.get("story_rank") or 1),
                }
    for ed in ("ca", "us", "in"):
        if ed not in out:
            out[ed] = build_fallback_poll(scripts, ed)
    return out


def _validate_push_teasers(raw_teasers, scripts: list[dict]) -> dict[str, str]:
    out: dict[str, str] = {}
    if isinstance(raw_teasers, dict):
        for ed in ("ca", "us", "in"):
            txt = _clean(strip_tags(str(raw_teasers.get(ed) or "")))[:240]
            if txt and 4 <= len(txt.split()) <= 28 and not _PROFANITY_PATTERN.search(txt):
                out[ed] = txt
    for ed in ("ca", "us", "in"):
        if ed not in out:
            out[ed] = build_fallback_push_teaser(scripts, ed)
    return out


def _collect(data: dict, pieces: list[Piece], model: str,
             hosts: tuple[str, str] = ("Vatzy", "Mina")) -> dict[str, Written]:
    out: dict[str, Written] = {}
    for p in pieces:
        if p.kind.startswith("open_") or p.kind.startswith("weekend_rewind_") or p.kind == "closer_special":
            raw = data.get(p.kind)
            if isinstance(raw, list) and raw and isinstance(raw[0], list):
                raw = raw[0]
        elif p.kind in ("open", "close"):
            variants = data.get(p.kind)
            n = int(p.key.rsplit("_", 1)[1]) - 1
            raw = variants[n] if isinstance(variants, list) and n < len(variants) else None
        else:
            group = data.get(p.kind)
            raw = group.get(p.section) if isinstance(group, dict) else None
        if isinstance(raw, list) and (p.kind.startswith("open") or p.kind == "close"):
            raw = [
                {**item, "text": strip_temporal_references(item.get("text", ""))}
                if isinstance(item, dict) else item
                for item in raw
            ]
        turns = validate_turns(raw, p.kind, p.section, hosts=hosts)
        if turns:
            out[p.key] = Written(turns, model)
    return out


def _ask_ai_impl(
    cfg,
    pieces: list[Piece],
    hosts: tuple[str, str],
    day: str,
    *,
    client: httpx.Client | None = None,
    yesterdays_opening: str | None = None,
    yesterdays_poll_results: dict[str, str] | None = None,
    week_highlights: dict[str, list[dict]] | None = None,
) -> tuple[dict[str, Written], dict, list[str]]:
    """One AI call for banter pieces plus daily polls, push teasers, and weekend highlights."""
    problems: list[str] = []
    models = llm.ai_provider_chain(cfg, bin_lookup=_agy_bin)
    if not models:
        return {}, {}, ["no AI key configured"]

    sections: dict[str, dict] = {}
    for p in pieces:
        if p.kind in ("tease", "bridge") and p.section:
            if p.section not in sections or p.kind == "tease":
                sections[p.section] = {
                    "title": topics.ALL_SECTIONS[p.section]["title"],
                    "tone": TONE.get(topics.base_section(p.section), "neutral"),
                    "headline": p.headline,
                    "summary": p.summary,
                }
    closer_kind, closer_label = day_closer_kind(day)
    payload: dict = {
        "date": day,
        "sections": sections,
        "closer_special": {"kind": closer_kind, "label": closer_label},
        "category_bridge_rules": (
            "CRITICAL CATEGORY ALIGNMENT: bridge[X] MUST strictly be the spoken transition ENTERING AND INTRODUCING section X. "
            "For example, bridge['science'] MUST introduce Science and NEVER mention sports. "
            "bridge['sports'] MUST introduce Sports and NEVER mention science or top headlines."
        ),
    }
    if yesterdays_opening:
        payload["yesterdays_opening"] = yesterdays_opening
    if yesterdays_poll_results:
        payload["yesterdays_poll_result"] = yesterdays_poll_results
    if week_highlights:
        payload["week_highlights"] = week_highlights

    own = client is None
    client = client or httpx.Client(timeout=60)
    try:
        for model, url, token, provider in models:
            messages = [
                {"role": "system", "content": _prompt(hosts)},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ]
            try:
                raw_text = llm.generate_chat_text(
                    client, model=model, url=url, token=token, provider=provider,
                    messages=messages, temperature=0.75, max_tokens=3600,
                    cli_timeout=65.0, bin_lookup=_agy_bin,
                )
                data = json.loads(raw_text)
                if not isinstance(data, dict):
                    raise ValueError("not a JSON object")
            except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, RuntimeError, subprocess.SubprocessError) as exc:
                problems.append(f"{provider} {model}: {exc.__class__.__name__}: {str(exc)[:120]}")
                log.warning("Podcast banter %s (%s) failed, trying next provider: %s",
                            provider, model, exc.__class__.__name__)
                continue
            extras = {
                "raw_polls": data.get("daily_polls"),
                "raw_teasers": data.get("push_teasers"),
            }
            return _collect(data, pieces, model, hosts), extras, problems
    finally:
        if own:
            client.close()
    log.warning("All %d podcast banter provider(s) failed (%d recorded problem(s))", len(models), len(problems))
    return {}, {}, problems


def ask_ai(cfg, pieces: list[Piece], hosts: tuple[str, str], day: str, *,
           client: httpx.Client | None = None,
           yesterdays_opening: str | None = None) -> tuple[dict[str, Written], list[str]]:
    """One AI call for the whole day's banter pieces; falls back gracefully on any failure."""
    written, _, problems = _ask_ai_impl(
        cfg, pieces, hosts, day, client=client, yesterdays_opening=yesterdays_opening,
    )
    return written, problems


def write_pieces_with_extras(
    cfg,
    pieces: list[Piece],
    hosts: tuple[str, str],
    day: str,
    scripts: list[dict],
    *,
    client: httpx.Client | None = None,
    yesterdays_opening: str | None = None,
    yesterdays_poll_results: dict[str, str] | None = None,
    week_highlights: dict[str, list[dict]] | None = None,
) -> tuple[dict[str, Written], dict, list[str]]:
    """Write every banter piece plus validated per-edition daily_polls and push_teasers."""
    try:
        written, raw_extras, problems = _ask_ai_impl(
            cfg, pieces, hosts, day, client=client,
            yesterdays_opening=yesterdays_opening,
            yesterdays_poll_results=yesterdays_poll_results,
            week_highlights=week_highlights,
        )
    except Exception as exc:  # noqa: BLE001 - banter must never take the pack down
        written, raw_extras, problems = {}, {}, [f"AI stage crashed: {exc.__class__.__name__}: {exc}"[:200]]
    for p in pieces:
        if p.key not in written:
            written[p.key] = template_piece(p, hosts)
    extras = {
        "daily_polls": _validate_daily_polls(raw_extras.get("raw_polls"), scripts),
        "push_teasers": _validate_push_teasers(raw_extras.get("raw_teasers"), scripts),
    }
    return written, extras, problems


def write_pieces(cfg, pieces: list[Piece], hosts: tuple[str, str], day: str, *,
                 client: httpx.Client | None = None,
                 yesterdays_opening: str | None = None) -> tuple[dict[str, Written], list[str]]:
    """Every piece gets lines: the AI's when valid, the template's otherwise."""
    try:
        written, problems = ask_ai(cfg, pieces, hosts, day, client=client, yesterdays_opening=yesterdays_opening)
    except Exception as exc:  # noqa: BLE001 - banter must never take the pack down
        written, problems = {}, [f"AI stage crashed: {exc.__class__.__name__}: {exc}"[:200]]
    for p in pieces:
        if p.key not in written:
            written[p.key] = template_piece(p, hosts)
    return written, problems


def scripts_from_pack(store, day: str) -> list[dict]:
    """Build script stubs from already-published ``story_audio`` rows so banter can be rebuilt alone."""
    seen: dict[tuple[str, int], dict] = {}
    for r in sorted(store.select("story_audio", {"date": f"eq.{day}"}), key=lambda r: (r["section"], r["rank"])):
        seen.setdefault((r["section"], r["rank"]), {
            "section": r["section"], "rank": r["rank"], "title": r.get("title", ""),
            "summary": _clip_summary(r.get("script", "")),
        })
    return list(seen.values())


def host_pair(cfg) -> tuple[str, str] | None:
    return tuple(cfg.podcast_hosts) if len(cfg.podcast_hosts) == 2 else None  # type: ignore[return-value]


def fetch_yesterdays_opening(store, day: str, hosts_id: str) -> str | None:
    """Fetch the most recent prior day's pod_open_1 transcript so today's opening never repeats it."""
    try:
        rows = store.select("podcast_clips", {"date": f"lt.{day}", "hosts": f"eq.{hosts_id}", "clip_key": "eq.pod_open_1"})
        if not rows:
            return None
        latest = max(rows, key=lambda r: str(r.get("date") or ""))
        return str(latest.get("text") or "").strip() or None
    except Exception:
        return None


def fetch_yesterdays_poll_results(store, day: str) -> dict[str, str]:
    """Fetch the most recent prior day's community poll winner per edition (best-effort)."""
    out: dict[str, str] = {}
    for ed in ("ca", "us", "in"):
        try:
            polls = store.select("daily_polls", {"date": f"lt.{day}", "edition": f"eq.{ed}"})
            if not polls:
                continue
            latest = max(polls, key=lambda r: str(r.get("date") or ""))
            p_date = str(latest.get("date") or "")
            opts = latest.get("options") or []
            if not p_date or not isinstance(opts, list) or not opts:
                continue
            votes = store.select("poll_votes", {"poll_date": f"eq.{p_date}", "edition": f"eq.{ed}"})
            if not votes:
                continue
            counts = [0] * len(opts)
            for v in votes:
                idx = int(v.get("option_idx", -1))
                if 0 <= idx < len(counts):
                    counts[idx] += 1
            total = sum(counts)
            if total <= 0:
                continue
            best_idx = max(range(len(counts)), key=lambda i: counts[i])
            pct = round((counts[best_idx] / total) * 100)
            out[ed] = f"Question: '{latest.get('question', '')}' -> {pct} percent voted '{opts[best_idx]}' ({total} votes)."
        except Exception:
            continue
    return out


def fetch_week_highlights(store, day: str, lookback_days: int = 6) -> dict[str, list[dict]]:
    """Fetch rank-1 lead headlines across recent days for Weekend Rewind specials."""
    highlights: dict[str, list[dict]] = {}
    try:
        from datetime import date as _date, timedelta

        cutoff = (_date.fromisoformat(str(day)) - timedelta(days=lookback_days)).isoformat()
        rows = store.select("story_audio", {"date": f"lt.{day}"})
        recent = [r for r in rows if str(r.get("date") or "") >= cutoff and int(r.get("rank") or 99) == 1]
        for ed, sec in (("ca", "top"), ("us", "top_us"), ("in", "top_in")):
            seen: set[str] = set()
            items: list[dict] = []
            for r in sorted((x for x in recent if x.get("section") == sec), key=lambda x: str(x.get("date") or ""), reverse=True):
                title = _clean(str(r.get("title") or ""))
                if not title or title.lower() in seen:
                    continue
                seen.add(title.lower())
                items.append({"date": str(r.get("date") or ""), "title": title})
                if len(items) >= 4:
                    break
            if items:
                highlights[ed] = items
    except Exception:
        return {}
    return highlights


def publish_daily_engagement_meta(store, day: str, daily_polls: dict[str, dict], push_teasers: dict[str, str]) -> None:
    """Best-effort upsert of per-edition daily polls & curiosity push teasers."""
    for ed in ("ca", "us", "in"):
        poll = (daily_polls or {}).get(ed)
        teaser = (push_teasers or {}).get(ed)
        if not poll and not teaser:
            continue
        row = {
            "date": day,
            "edition": ed,
            "question": (poll or {}).get("question") or "What's today's biggest story?",
            "options": (poll or {}).get("options") or ["Big deal", "Overblown", "Wait & see"],
            "story_section": (poll or {}).get("story_section") or ("top" if ed == "ca" else f"top_{ed}"),
            "story_rank": int((poll or {}).get("story_rank") or 1),
            "push_teaser": teaser or None,
        }
        try:
            store.insert("daily_polls", row, on_conflict="date,edition")
        except Exception as exc:
            log.debug("Could not upsert daily_polls row (%s/%s): %s", day, ed, exc)


async def build_podcast(cfg, store, scripts: list[dict], *, day: str, base: str,
                        force: bool = False, client: httpx.Client | None = None,
                        meta_out: dict | None = None) -> list[dict]:
    """Voice and publish the day's banter. Returns the published rows ([] when the mode is off)."""
    from . import storypack

    if not cfg.podcast_enabled:
        return []
    pair = host_pair(cfg)
    if not pair:
        raise PodcastIncomplete(f"PODCAST_HOSTS needs exactly two voice ids, got {list(cfg.podcast_hosts)}")
    hosts_id = "+".join(pair)
    names = (storypack.voice_name(pair[0]).split()[0], storypack.voice_name(pair[1]).split()[0])

    yesterdays_opening = fetch_yesterdays_opening(store, day, hosts_id)
    yesterdays_poll_results = fetch_yesterdays_poll_results(store, day)
    week_highlights = fetch_week_highlights(store, day) if _is_weekend(day) else {}
    include_teasers = bool(getattr(cfg, "podcast_include_teasers", False))
    pieces = plan_pieces(scripts, include_teasers=include_teasers, include_specials=True, day=day)
    written, extras, problems = await asyncio.to_thread(
        write_pieces_with_extras, cfg, pieces, names, day, scripts,
        client=client, yesterdays_opening=yesterdays_opening,
        yesterdays_poll_results=yesterdays_poll_results,
        week_highlights=week_highlights,
    )
    if meta_out is not None:
        meta_out.update(extras)
    publish_daily_engagement_meta(store, day, extras.get("daily_polls") or {}, extras.get("push_teasers") or {})
    for problem in problems:
        log.warning("podcast writer: %s", problem)

    existing = {r["clip_key"]: r for r in store.select("podcast_clips", {"date": f"eq.{day}", "hosts": f"eq.{hosts_id}"})}
    rows: list[dict] = []
    failed: list[str] = []
    async with httpx.AsyncClient(timeout=180) as http:
        for p in pieces:
            w = written[p.key]
            text = transcript(w.turns, names)
            have = existing.get(p.key)
            if not force and have and have.get("text") == text and have.get("audio_path"):
                rows.append(have)
                continue
            try:
                raw_turns: list[tuple[bytes, float, float]] = []
                use_mod = topic_modulation_enabled()
                piece_sec = p.section or ("top" if p.kind.startswith("open") else "markets")
                is_mlx = _is_mlx_backend()
                default_gap = 0.26 if (p.kind.startswith("open") or topics.base_section(piece_sec) in SOBER_SECTIONS) else 0.20
                turn_gap = default_gap if is_mlx else 0.35
                for who, line in w.turns:
                    clean_line = strip_speaker_prefix(line, names) or line
                    if use_mod:
                        profile = voice_profile_for_turn(piece_sec, who, headline=p.headline, summary=p.summary)
                        if is_mlx:
                            mod_kwargs = {
                                k: v for k, v in profile.items()
                                if k in {"pace", "temperature", "top_p", "repetition_penalty", "style"} and v != ""
                            }
                        else:
                            mod_kwargs = profile
                    else:
                        mod_kwargs = {}
                    raw_audio, seconds = await storypack.synthesise(http, base, clean_line, pair[who], fmt="wav", **mod_kwargs)
                    raw_turns.append((raw_audio, seconds, turn_gap))
                data, total, _ = await asyncio.to_thread(stitch_turn_audio, raw_turns)
                path = f"podcast/{day}/{p.key}-{hosts_id.replace('+', '__')}-{hashlib.sha256(data).hexdigest()[:8]}.mp3"
                await asyncio.to_thread(storypack._publish_audio_file, store, path, data)
                row = {"date": day, "hosts": hosts_id, "clip_key": p.key, "text": text,
                       "duration": round(total, 3), "audio_path": path, "writer": w.writer}
                store.insert("podcast_clips", row, on_conflict="date,hosts,clip_key")
                rows.append(row)
                log.info("[podcast] %-22s %5.1fs (%s)", p.key, total, w.writer)
            except Exception as exc:  # noqa: BLE001 - one piece's failure skips that piece only
                if isinstance(exc, storypack.VoiceServiceDown):
                    failed.append(f"{p.key}: voice service down")
                    break
                failed.append(f"{p.key}: {exc.__class__.__name__}: {exc}"[:200])

    keys = {r["clip_key"] for r in rows}
    if any(k.startswith("pod_open_") for k in keys) and any(k.startswith("pod_close_") for k in keys):
        store.insert("podcast_clips", {
            "date": day, "hosts": hosts_id, "clip_key": READY_KEY, "text": f"{len(rows)} pieces",
            "duration": 0, "audio_path": f"podcast/{day}/{READY_KEY}-{hosts_id.replace('+', '__')}.mp3",
            "writer": "marker"}, on_conflict="date,hosts,clip_key")
    else:
        store.delete("podcast_clips", {"date": f"eq.{day}", "hosts": f"eq.{hosts_id}", "clip_key": f"eq.{READY_KEY}"})
        failed.append("no complete opening and closing: podcast not marked ready")
    if failed:
        raise PodcastIncomplete("; ".join(failed)[:600])
    return rows
