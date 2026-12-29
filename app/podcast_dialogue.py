"""Two-host story dialogue generation, validation, fallback, and TTS synthesis."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from . import audio, llm, topics
from .podcast_prompts import (
    _ANGLE_LENS,
    BATCH_STORY_DIALOGUE_PROMPT,
    SOBER_STORY_FORMAT_KEYS,
    STORY_DIALOGUE_PROMPT,
    STORY_FORMAT_KEYS,
    STORY_FORMATS,
)
from .podcast_text import (
    _BAD,
    _PROFANITY_PATTERN,
    _TAG,
    _TAG_START,
    HEAVY_SECTIONS,
    MAX_TAGS,
    SOBER_KEYWORDS,
    SOBER_SECTIONS,
    TONE,
    _clean,
    _is_redundant_with_headline,
    _split_sentences,
    clean_headline,
    is_unbound_story_lead,
    sanitize_turn_text,
    strip_repetition_stutter,
    strip_speaker_prefix,
    strip_tags,
)
from .summarizer import strip_metadata_noise
from .tts import SAMPLE_RATE
from .tts.text import voice_normalize

log = logging.getLogger(__name__)

STORY_DIALOGUE_VERSION = "v5"
PURPOSE_PAUSES: dict[str, float] = {
    "lead": 0.44,
    "question": 0.56,
    "reaction": 0.28,
    "context": 0.42,
    "implication": 0.46,
    "takeaway": 0.50,
}
VALID_PURPOSES = frozenset(PURPOSE_PAUSES)

_TOPIC_FORMAT_POOLS: dict[str, tuple[str, ...]] = {
    "sober": SOBER_STORY_FORMAT_KEYS,
    "markets": ("explainer_reactions", "mild_disagreement", "question_led", "reversal", "lead_takeaway", "solo_matthew"),
    "ai": ("question_led", "reversal", "explainer_reactions", "conversational_dialogue", "mild_disagreement", "quick_hit"),
    "tech": ("question_led", "reversal", "explainer_reactions", "conversational_dialogue", "mild_disagreement", "quick_hit"),
    "science": ("question_led", "reversal", "explainer_reactions", "conversational_dialogue", "mild_disagreement", "quick_hit"),
    "sports": ("conversational_dialogue", "quick_hit", "reversal", "explainer_reactions", "lead_takeaway", "solo_kelly"),
    "entertainment": ("conversational_dialogue", "quick_hit", "reversal", "explainer_reactions", "lead_takeaway", "solo_kelly"),
}

_SCRIPT_LINE_RE = re.compile(r"^\s*\[?([A-Za-z]+)\]?\s*:\s*(.+)$")
_METADATA_LINE_RE = re.compile(
    r"\b(?:date|source|summary|journal reference)\s*[:;,]+\s*"
    r"(?:november|december|january|february|march|april|may|june|july|august|"
    r"september|october|\d{4}|reuters|associated press|nasa)\b",
    re.I,
)
_ROBO_FILLER_RE = re.compile(
    r"\b(?:reporting (?:there )?from|that comes from|key developments we are tracking|"
    r"here is what is developing|leading our coverage today|full details on that story)\b",
    re.I,
)
_EXTRA_TOPIC_STOP = frozenset({"full", "text", "report", "reports", "news", "story", "stories", "ceo"})


def _resolve_agy_bin() -> str | None:
    """Resolve _agy_bin via app.podcast when loaded so test monkeypatches on podcast._agy_bin apply."""
    mod = sys.modules.get("app.podcast")
    fn = getattr(mod, "_agy_bin", None) if mod is not None else None
    return fn() if callable(fn) else llm.agy_bin()


def is_solo_format(fmt_key: str | None) -> bool:
    """Return True if the story format is anchored by a single host."""
    return fmt_key in ("solo_matthew", "solo_kelly")


def solo_host_index(fmt_key: str | None, hosts: tuple[str, str] = ("Vatzy", "Mina")) -> int:
    """Return speaker index for a solo format: 0 for host A, 1 for host B."""
    return 1 if fmt_key == "solo_kelly" else 0


def select_story_format(
    section: str,
    rank: int,
    *,
    sober: bool = False,
    previous_format: str | None = None,
    day: str | None = None,
) -> tuple[str, str]:
    """Deterministically pick a topic-aware story format so adjacent stories never repeat."""
    base_sec = topics.base_section(section or "top")
    if day and not sober and int(rank or 0) == 1:
        try:
            from datetime import date as _date

            ordinal = _date.fromisoformat(str(day)).toordinal()
        except ValueError:
            ordinal = None
        if ordinal is not None:
            if base_sec == "top":
                return "deep_dive", STORY_FORMATS["deep_dive"]
            if (ordinal % 2 == 0 and base_sec == "markets") or (ordinal % 2 == 1 and base_sec == "ai"):
                return "pushback_debate", STORY_FORMATS["pushback_debate"]
    if sober:
        pool = _TOPIC_FORMAT_POOLS["sober"]
    else:
        pool = _TOPIC_FORMAT_POOLS.get(base_sec, STORY_FORMAT_KEYS)
    sec_offset = int(hashlib.sha1((section or "top").encode("utf-8")).hexdigest()[:6], 16)
    idx = (sec_offset + max(1, int(rank)) - 1) % len(pool)
    chosen = pool[idx]
    if previous_format and chosen == previous_format and len(pool) > 1:
        chosen = pool[(idx + 1) % len(pool)]
    return chosen, STORY_FORMATS[chosen]


def select_story_lead(brief: dict, hosts: tuple[str, str] = ("Vatzy", "Mina")) -> str:
    """Assign who leads the story based on topic weight, with occasional role-reversal moments."""
    a, b = hosts
    base_sec = topics.base_section(brief.get("section") or "top")
    sober = bool(brief.get("sober"))
    story_hash = int(hashlib.sha1(str(brief.get("story_id") or "").encode("utf-8")).hexdigest()[:6], 16)
    role_reversal = (not sober) and (story_hash % 5 == 0)

    if sober or base_sec in HEAVY_SECTIONS:
        if role_reversal:
            return (
                f"Lead Host: {b} ('b') opens this one in a rare serious role reversal—she drops the playfulness "
                f"and says this story actually matters, while {a} ('a') grounds the numbers and implications."
            )
        return (
            f"Lead Host: {a} ('a', speaker 0) leads this story with steady, measured gravity. "
            f"{b} ('b', speaker 1) supports with quieter, grounded reactions and drops the playfulness."
        )

    if role_reversal:
        return (
            f"Lead Host: {a} ('a') leads, but gets slightly caught off guard by how unusual or surprising this story is, "
            f"while {b} ('b') plays off his reaction."
        )
    return (
        f"Lead Host: {b} ('b', speaker 1) leads this story with lively curiosity and energy. "
        f"{a} ('a', speaker 0) plays it deadpan and grounded against her energy."
    )


@dataclass
class DialogueTurn:
    speaker: int
    text: str
    purpose: str = "context"
    fact_refs: list[str] = field(default_factory=list)
    pause_after: float = 0.36


@dataclass
class StoryDialogue:
    story_id: str
    section: str
    headline: str
    summary: str
    turns: list[DialogueTurn]
    writer: str = "built-in"
    story_format: str = "question_led"
    deeper: list[dict[str, str]] = field(default_factory=list)


_DEEPER_STOP = frozenset({
    "this", "that", "with", "from", "have", "has", "were", "been", "will", "would", "could", "their",
    "there", "which", "about", "after", "before", "into", "over", "than", "then", "they", "them",
    "also", "just", "more", "some", "what", "when", "while", "your", "said", "says",
})


def _content_tokens(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", (text or "").lower()) if len(w) >= 4 and w not in _DEEPER_STOP}


def _overlap_ratio(text: str, reference: str) -> float:
    """Share of ``text``'s content words that already appear in ``reference``."""
    tokens = _content_tokens(text)
    if not tokens:
        return 0.0
    return len(tokens & _content_tokens(reference)) / len(tokens)


def spoken_text_of(turns) -> str:
    """Plain spoken words of a dialogue (or a published ``[Name] ...`` script)."""
    if isinstance(turns, str):
        return re.sub(r"\[[A-Za-z][A-Za-z0-9 &._-]{1,24}\]\s*", " ", turns)
    return " ".join(strip_tags(getattr(t, "text", "") or "") for t in turns)


_DEEPER_LABELS = ("Background", "More detail", "Also in the story")
_DEEPER_MAX_OVERLAP = 0.55


def build_fallback_deeper(brief: dict, spoken_text: str = "") -> list[dict[str, str]]:
    """Fallback 'Go Deeper' bullets built ONLY from article facts the hosts did not already say.

    Returns an empty list when the article offers nothing new, so the app hides the section
    rather than echoing the audio back at the listener.
    """
    pool: list[str] = []
    for f in (brief.get("extra_facts") or []):
        if isinstance(f, dict) and f.get("fact"):
            pool.append(str(f["fact"]))
    facts = [str(f.get("fact") or "") for f in (brief.get("facts") or []) if isinstance(f, dict)]
    pool.extend(facts[1:])  # F1 is the headline, which the hosts always open with
    out: list[dict[str, str]] = []
    seen: list[str] = []
    for raw in pool:
        text = _clean(strip_tags(raw))
        words = len(text.split())
        if not text or not (6 <= words <= 38) or text.endswith("?"):
            continue
        if _BAD.search(text) or _PROFANITY_PATTERN.search(text):
            continue
        if spoken_text and _overlap_ratio(text, spoken_text) > _DEEPER_MAX_OVERLAP:
            continue
        if any(_overlap_ratio(text, prev) > _DEEPER_MAX_OVERLAP for prev in seen):
            continue
        seen.append(text)
        out.append({"label": _DEEPER_LABELS[len(out)], "text": text})
        if len(out) >= 3:
            break
    return out


def validate_deeper(raw_deeper, spoken_text: str = "") -> list[dict[str, str]]:
    """Validate optional LLM 'deeper' bullets: up to 3 clean {label, text} items.

    When ``spoken_text`` is given, bullets that merely repeat what the hosts said are dropped.
    """
    if not isinstance(raw_deeper, list):
        return []
    out: list[dict[str, str]] = []
    for item in raw_deeper:
        if not isinstance(item, dict):
            continue
        label = _clean(strip_tags(str(item.get("label") or ""))).strip(" :")[:32]
        text = _clean(strip_tags(str(item.get("text") or "")))[:240]
        if not label or not text or len(text.split()) < 4 or text.endswith("?"):
            continue
        if _BAD.search(text) or _PROFANITY_PATTERN.search(text):
            continue
        if spoken_text and _overlap_ratio(text, spoken_text) > _DEEPER_MAX_OVERLAP:
            continue
        if any(_overlap_ratio(text, prev["text"]) > _DEEPER_MAX_OVERLAP for prev in out):
            continue
        out.append({"label": label, "text": text})
        if len(out) >= 3:
            break
    return out


def _find_prior_coverage(headline: str, recent_headlines: list[dict] | None) -> dict | None:
    """Return a recent prior story sharing >= 2 substantive topic terms with today's headline."""
    if not headline or not recent_headlines:
        return None
    curr_norm = re.sub(r"[^a-z0-9 ]+", "", headline.lower()).strip()
    best: tuple[int, dict] | None = None
    for item in recent_headlines:
        if not isinstance(item, dict):
            continue
        prior_title = _clean(str(item.get("title") or item.get("headline") or ""))
        if not prior_title:
            continue
        prior_norm = re.sub(r"[^a-z0-9 ]+", "", prior_title.lower()).strip()
        if not prior_norm or prior_norm == curr_norm:
            continue
        shared = _shared_topic_terms(prior_title, headline)
        if len(shared) >= 2 and (best is None or len(shared) > best[0]):
            best = (len(shared), {"title": prior_title, "date": str(item.get("date") or ""), "shared": shared})
    return best[1] if best else None


def _story_dialogue_obj(
    brief: dict,
    turns: list[DialogueTurn],
    *,
    summary: str | None = None,
    writer: str = "built-in",
    story_format: str = "question_led",
    deeper: list[dict[str, str]] | None = None,
) -> StoryDialogue:
    spoken = spoken_text_of(turns)
    cleaned_deeper = validate_deeper(deeper, spoken) if deeper else []
    resolved_deeper = cleaned_deeper or build_fallback_deeper(brief, spoken)
    return StoryDialogue(
        story_id=brief["story_id"],
        section=brief["section"],
        headline=brief["headline"],
        summary=summary if summary is not None else brief["summary"],
        turns=turns,
        writer=writer,
        story_format=story_format,
        deeper=resolved_deeper,
    )


def build_story_brief(story: dict) -> dict:
    """Extract a grounded factual brief (F1..Fn) from an enriched story dict."""
    sec = str(story.get("section") or "top")
    base_sec = topics.base_section(sec)
    raw_head = clean_headline(story.get("title") or story.get("headline") or "")
    headline = voice_normalize(_clean(raw_head).rstrip("."), preserve_tags=False)
    raw_source = _clean(story.get("source") or "News wire")
    source = raw_source.split("·")[0].strip() or raw_source
    raw_sum = strip_metadata_noise(story.get("summary") or "")
    summary = voice_normalize(_clean(raw_sum), preserve_tags=False)
    raw_body = strip_metadata_noise(str(story.get("article_text") or story.get("summary") or story.get("script") or ""))

    candidates: list[str] = []
    if summary:
        candidates.extend(_split_sentences(summary))
    if raw_body and raw_body != summary:
        candidates.extend(_split_sentences(raw_body))

    head_norm = headline.lower().rstrip(".")
    seen_facts: set[str] = {head_norm, *{p.lower().rstrip(".") for p in _split_sentences(headline)}}

    facts: list[dict[str, str]] = []
    extra_facts: list[dict[str, str]] = []
    if headline:
        facts.append({"id": "F1", "fact": headline if headline.endswith((".", "!", "?")) else f"{headline}."})

    for sent in candidates:
        s_clean = strip_repetition_stutter(_clean(sent))
        if not s_clean or len(s_clean.split()) < 3:
            continue
        if re.search(r"\b(?:date|source|summary|author|published|journal reference)\s*[:;,]", s_clean, re.I):
            continue
        v_fact = voice_normalize(s_clean, preserve_tags=False)
        v_norm = v_fact.lower().rstrip(".")
        if v_norm in seen_facts:
            continue
        seen_facts.add(v_norm)
        fact_text = v_fact if v_fact.endswith((".", "!", "?")) else f"{v_fact}."
        if len(facts) < 6:
            facts.append({"id": f"F{len(facts) + 1}", "fact": fact_text})
        elif len(extra_facts) < 8:
            # Deeper article detail the hosts are not given: it powers the 'Go deeper' card.
            extra_facts.append({"id": f"E{len(extra_facts) + 1}", "fact": fact_text})
        else:
            break

    has_sensitive_keyword = any(kw in headline.lower() or kw in summary.lower() for kw in SOBER_KEYWORDS)
    return {
        "story_id": str(story.get("id") or story.get("url") or f"{sec}-{story.get('rank', 1)}"),
        "section": sec,
        "section_title": topics.ALL_SECTIONS.get(sec, {}).get("title", sec.title()),
        "rank": int(story.get("rank") or 1),
        "headline": headline,
        "source": source,
        "summary": summary or headline,
        "tone": TONE.get(base_sec, "warm and informative"),
        "sober": (base_sec in SOBER_SECTIONS) or has_sensitive_keyword,
        "facts": facts,
        "extra_facts": extra_facts,
    }


def _speaker_index(raw_speaker: str, hosts: tuple[str, str] = ("Vatzy", "Mina")) -> int | None:
    s = str(raw_speaker or "").strip().lower()
    h0, h1 = hosts[0].lower(), hosts[1].lower()
    if s in ("a", "0", h0, f"{h0}_reference"):
        return 0
    if s in ("b", "1", h1, f"{h1}_reference"):
        return 1
    return None


def parse_story_dialogue_payload(
    raw: str | dict | list | None,
    hosts: tuple[str, str] = ("Vatzy", "Mina"),
) -> dict | list | None:
    """Parse either JSON dialogue output or plain 'VATZY: ... / MINA: ...' script lines."""
    if isinstance(raw, (dict, list)):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, (dict, list)):
            return parsed
    except Exception:
        pass

    turns: list[dict] = []
    for line in text.splitlines():
        m = _SCRIPT_LINE_RE.match(line.strip())
        if not m:
            continue
        speaker_tok, spoken = m.group(1), m.group(2).strip()
        if _speaker_index(speaker_tok, hosts) is not None and spoken:
            turns.append({"speaker": speaker_tok, "text": spoken})
    return {"turns": turns} if turns else None


def _clean_opening_turn(text: str, story_brief: dict) -> str | None:
    """Apply adjacent-story anti-repetition & headline guards on Turn 1; return None if rejected."""
    prev_lead = str(story_brief.get("prev_lead") or "").strip().lower()
    if prev_lead:
        if re.search(r"^\s*(?:and\s+)?staying\s+with\b", prev_lead):
            bad_stay = re.compile(r"^\s*(?:and\s+)?staying\s+with\s+[^,]+,\s*", re.I)
            if bad_stay.search(text):
                text = bad_stay.sub("", text).strip()
                if text and text[0].islower():
                    text = text[0].upper() + text[1:]
        prev_stem = " ".join(re.findall(r"[a-z0-9]+", prev_lead)[:4])
        curr_stem = " ".join(re.findall(r"[a-z0-9]+", text.lower())[:4])
        if prev_stem and curr_stem and prev_stem == curr_stem:
            return None

    for term in story_brief.get("shared_prev_terms") or ():
        bad_shift = re.compile(
            rf"^\s*(?:and\s+)?(?:turn(?:ing)?(?:\s+now)?|switch(?:ing)?(?:\s+now)?|"
            rf"shifting(?:\s+now)?|over(?:\s+now)?)\s+(?:to|at)\s+{re.escape(term)}\s*(?:,\s*where\s+|,\s*)",
            re.I,
        )
        if bad_shift.search(text):
            stripped = bad_shift.sub("", text).strip()
            if stripped:
                text = f"Also at {term.title()}, {stripped[0].lower()}{stripped[1:]}"
                break

    words_only = strip_tags(text)
    h_clean = re.sub(r"[^a-z0-9 ]+", "", story_brief.get("headline", "").lower()).strip()
    w_clean = re.sub(r"[^a-z0-9 ]+", "", words_only.lower()).strip()
    if h_clean and (w_clean == h_clean or w_clean.startswith(h_clean)):
        return None
    if is_unbound_story_lead(words_only, str(story_brief.get("headline") or "")):
        log.debug("Rejecting story dialogue: Turn 1 missing headline entity or unbound lead: %s", words_only[:80])
        return None
    return text


def validate_story_dialogue(
    raw: dict | list | str | None,
    story_brief: dict,
    hosts: tuple[str, str] = ("Vatzy", "Mina"),
    *,
    min_turns: int | None = None,
    max_turns: int | None = None,
) -> list[DialogueTurn] | None:
    """Validate LLM-generated story dialogue turns against podcast editorial & TTS rules."""
    fmt_key = str(story_brief.get("story_format") or "")
    is_solo = is_solo_format(fmt_key)
    solo_spk = solo_host_index(fmt_key, hosts) if is_solo else None
    if min_turns is None:
        if is_solo:
            min_turns = 1
        elif fmt_key == "deep_dive":
            min_turns = 4
        elif fmt_key == "pushback_debate":
            min_turns = 3
        else:
            min_turns = 2
    if max_turns is None:
        max_turns = 3 if is_solo else (6 if fmt_key == "pushback_debate" else 7)
    max_total_words = 240 if fmt_key == "deep_dive" else (185 if fmt_key == "pushback_debate" else 190)

    if isinstance(raw, str):
        raw = parse_story_dialogue_payload(raw, hosts)
    turns_raw = raw.get("turns") if isinstance(raw, dict) else raw
    if not isinstance(turns_raw, list) or not (min_turns <= len(turns_raw) <= max_turns):
        return None

    sober = bool(story_brief.get("sober"))
    valid_fact_ids = {f["id"] for f in story_brief.get("facts", []) if isinstance(f, dict) and "id" in f}
    parsed: list[DialogueTurn] = []
    total_words = total_tags = consecutive = 0
    last_speaker: int | None = None

    for item in turns_raw:
        if not isinstance(item, dict):
            return None
        who = _speaker_index(item.get("speaker", ""), hosts)
        if who is None or (is_solo and who != solo_spk):
            return None
        if not is_solo:
            consecutive = consecutive + 1 if who == last_speaker else 1
            if consecutive > 2:
                return None
            last_speaker = who

        text = sanitize_turn_text(item.get("text", ""), hosts)
        if len(parsed) == 1 and not is_solo:
            text = _clean(_TAG_START.sub("", text))

        words_only = strip_tags(text)
        word_count = len(words_only.split())
        if (
            not words_only
            or not (1 <= word_count <= 68)
            or _BAD.search(words_only)
            or _PROFANITY_PATTERN.search(words_only)
            or _METADATA_LINE_RE.search(text)
            or _ROBO_FILLER_RE.search(text)
        ):
            return None

        if any(len([w for w in s.strip().split() if w]) > 24 for s in re.split(r"(?<=[.!?])\s+", words_only)):
            return None

        if not parsed:
            text_or_none = _clean_opening_turn(text, story_brief)
            if text_or_none is None:
                return None
            text = text_or_none
            words_only = strip_tags(text)
            word_count = len(words_only.split())

        tags_in_turn = len(_TAG.findall(text))
        total_tags += tags_in_turn
        if sober:
            text = words_only
        elif total_tags > 1 and tags_in_turn > 0:
            text = strip_tags(text)
            total_tags = 1

        purpose = str(item.get("purpose") or ("reaction" if word_count <= 3 else "context")).strip().lower()
        if purpose not in VALID_PURPOSES:
            purpose = "reaction" if word_count <= 3 else "context"

        raw_refs = item.get("fact_refs")
        fact_refs = [str(r).strip().upper() for r in raw_refs if str(r).strip()] if isinstance(raw_refs, list) else []
        if valid_fact_ids:
            fact_refs = [r for r in fact_refs if r in valid_fact_ids] or ["F1"]

        pause_after = 0.28 if (word_count <= 3 and purpose != "question") else PURPOSE_PAUSES.get(purpose, 0.36)
        total_words += word_count
        parsed.append(DialogueTurn(who, text, purpose, fact_refs, pause_after))

    if is_solo:
        if not (18 <= total_words <= 120):
            return None
    elif len({t.speaker for t in parsed}) < 2 or not (20 <= total_words <= max_total_words):
        return None
    if not sober and total_tags > MAX_TAGS:
        return None
    return parsed


def _make_turn(speaker: int, fact: tuple[str, str], purpose: str) -> DialogueTurn:
    return DialogueTurn(
        speaker=speaker,
        text=fact[1],
        purpose=purpose,
        fact_refs=[fact[0]],
        pause_after=PURPOSE_PAUSES[purpose],
    )


def fallback_story_dialogue(story: dict, hosts: tuple[str, str] = ("Vatzy", "Mina")) -> StoryDialogue:
    """Deterministic, strictly factual exchange built from extracted article sentences."""
    brief = build_story_brief(story)
    base_sec = topics.base_section(brief.get("section") or "top")
    lead_speaker = 0 if (brief["sober"] or base_sec in HEAVY_SECTIONS or brief["rank"] % 2 == 1) else 1
    co_speaker = 1 - lead_speaker
    headline_raw = brief["headline"].rstrip(".")
    headline_sent = headline_raw if headline_raw.endswith((".", "!", "?")) else f"{headline_raw}."
    fmt_key, _ = select_story_format(brief["section"], brief["rank"], sober=brief["sober"])

    body_facts: list[tuple[str, str]] = []
    seen_body = {headline_raw.lower().rstrip(".")}
    for f in brief["facts"]:
        fid = str(f.get("id") or "F1")
        if fid == "F1":
            continue
        txt = f.get("fact", "").strip()
        norm = txt.lower().rstrip(".")
        if norm and norm not in seen_body:
            seen_body.add(norm)
            body_facts.append((fid, txt))

    lead_is_unbound = bool(body_facts and is_unbound_story_lead(body_facts[0][1], brief["headline"]))
    if body_facts and not lead_is_unbound:
        if len(body_facts) == 1 and brief["rank"] > 1:
            lead_fact, remaining_facts = ("F1", headline_sent), body_facts
        else:
            lead_fact, remaining_facts = body_facts[0], body_facts[1:]
    else:
        lead_fact = ("F1", headline_sent)
        candidate_facts = body_facts[1:] if lead_is_unbound else body_facts
        remaining_facts = [bf for bf in candidate_facts if not _is_redundant_with_headline(bf[1], brief["headline"])]

    if is_solo_format(fmt_key):
        solo_spk = solo_host_index(fmt_key, hosts)
        turns = [_make_turn(solo_spk, lead_fact, "lead")]
        if remaining_facts:
            turns.append(_make_turn(solo_spk, remaining_facts[0], "takeaway"))
        if len(remaining_facts) > 1 and len(lead_fact[1].split()) + len(remaining_facts[0][1].split()) < 35:
            turns.append(DialogueTurn(solo_spk, remaining_facts[1][1], "context", [remaining_facts[1][0]], PURPOSE_PAUSES["takeaway"]))
        return _story_dialogue_obj(brief, turns, story_format=fmt_key)

    if not remaining_facts:
        return _story_dialogue_obj(
            brief, [_make_turn(lead_speaker, lead_fact, "lead")],
            story_format="solo_matthew" if lead_speaker == 0 else "solo_kelly",
        )

    if len(remaining_facts) == 1 or fmt_key == "lead_takeaway":
        return _story_dialogue_obj(
            brief,
            [_make_turn(lead_speaker, lead_fact, "lead"), _make_turn(co_speaker, remaining_facts[0], "takeaway")],
            story_format="lead_takeaway",
        )

    schedule = [(co_speaker, "context"), (lead_speaker, "implication"), (co_speaker, "takeaway")]
    turns = [_make_turn(lead_speaker, lead_fact, "lead")]
    for fact, (spk, purpose) in zip(remaining_facts, schedule):
        turns.append(_make_turn(spk, fact, purpose))
    return _story_dialogue_obj(brief, turns, story_format=fmt_key)


def _shared_topic_terms(prev_headline: str, curr_headline: str) -> list[str]:
    """Return shared substantive subject words between two consecutive headlines."""
    stop = topics._TOPIC_STOP | _EXTRA_TOPIC_STOP
    p_words = [w for w in re.findall(r"[a-z0-9]+", (prev_headline or "").lower()) if len(w) >= 4 and w not in stop]
    c_set = {w for w in re.findall(r"[a-z0-9]+", (curr_headline or "").lower()) if len(w) >= 4 and w not in stop}
    shared: list[str] = []
    for w in p_words:
        if w in c_set and w not in shared:
            shared.append(w)
    return shared


def _dialogue_cache_path(cfg, brief: dict, hosts: tuple[str, str], fmt_key: str = "",
                         prev_title: str = "", prev_lead: str = "") -> Path | None:
    cache_root = getattr(cfg, "cache_dir", None)
    if not cache_root:
        return None
    folder = Path(cache_root) / "story_dialogue"
    folder.mkdir(parents=True, exist_ok=True)
    fingerprint = json.dumps(
        {
            "v": STORY_DIALOGUE_VERSION,
            "hosts": hosts,
            "format": fmt_key,
            "headline": brief["headline"],
            "facts": brief["facts"],
            "prev": prev_title[:120],
            "prev_lead": prev_lead[:80],
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return folder / f"{hashlib.sha256(fingerprint.encode('utf-8')).hexdigest()[:16]}.{STORY_DIALOGUE_VERSION}.json"


def _extract_prev_lead(previous_story: dict | None, previous_dialogue: StoryDialogue | None) -> str:
    if previous_dialogue and getattr(previous_dialogue, "turns", None):
        return _clean(previous_dialogue.turns[0].text)
    if not previous_story:
        return ""
    raw_prev = str(previous_story.get("script") or "")
    m = re.search(r"\[(?:Vatzy|Mina|Matthew|Kelly|[A-Za-z]+)\]\s*([^[\n]+)", raw_prev)
    if m:
        return _clean(m.group(1))
    sents = _split_sentences(raw_prev)
    return _clean(sents[0]) if sents else ""


def _build_transition_instruction(brief: dict, prev_title: str, prev_lead: str, shared_terms: list[str]) -> str:
    if brief["rank"] <= 1 and not prev_title:
        return ("Transition: This is the first story in the section. Open directly into the story hook with no greeting, "
                "no show intro, and no 'Next up'.")
    if prev_title and shared_terms:
        topic_str = ", ".join(t.title() for t in shared_terms[:3])
        anti_repeat = ""
        if prev_lead:
            anti_repeat = (
                f'\nCRITICAL ANTI-ITERATION RULE: The previous story opened with:\n  "{prev_lead[:120]}"\n'
                f"You MUST NOT use similar opening words, repetitive transition formulas, or repeat phrases like "
                f"'Staying with {shared_terms[0].title()} for a moment'. Use a completely different angle connector."
            )
        return (
            f"Transition: CONTINUING DEVELOPING STORY ({topic_str}) WITH A DISTINCT ANGLE.\n"
            f"The previous story was '{prev_title[:90]}', which already introduced the initial angle.\n"
            f"CRITICAL: Do NOT introduce {topic_str} as if it is a brand new subject (never say 'Turn now to {topic_str}' or 'Turning to {topic_str}').\n"
            f"At the same time, NEVER repeat formulaic pivot crutches like 'Staying with {shared_terms[0].title()} for a moment'.\n"
            f"Connect organically based on the specific new angle.{anti_repeat}"
        )
    if prev_title:
        return (
            f"Transition: The previous story in this section was '{prev_title[:90]}'. "
            "Do NOT use a stock transition formula (no 'On a different note', 'Speaking of', 'Meanwhile', 'Next up', or 'Moving on'). "
            "Just open straight into this story's concrete subject, action, or surprising detail, like a real podcast host moving effortlessly to the next item."
        )
    return "Transition: Begin Turn 1 directly with the news hook without repeating 'Next up', 'Moving on', or 'Turn now to'."


def _dialogue_shape_instruction(fmt_key: str, hosts: tuple[str, str], lead_speaker: str, co_speaker: str) -> str:
    deeper_block = """  "deeper": [
    {"label": "Background", "text": "12-25 NEW words from more_facts that the turns do NOT say (omit the whole field if nothing new)"},
    {"label": "By the numbers", "text": "12-25 NEW words, never a repeat of a spoken line"}
  ],"""
    if is_solo_format(fmt_key):
        idx = solo_host_index(fmt_key, hosts)
        letter = "a" if idx == 0 else "b"
        return f"""Return ONLY valid JSON of this exact shape (1 to 2 turns total by {hosts[idx]} ('{letter}'), 25 to 65 words total across all turns):
{{
  "summary": "1-2 sentence neutral card summary (30-50 words) built strictly from the facts",
{deeper_block}
  "turns": [
    {{"speaker": "{letter}", "purpose": "lead", "fact_refs": ["F1"], "text": "..."}},
    {{"speaker": "{letter}", "purpose": "takeaway", "fact_refs": ["F2"], "text": "..."}}
  ]
}}"""
    if fmt_key == "lead_takeaway":
        return f"""Return ONLY valid JSON of this exact shape (EXACTLY 2 turns total: Turn 1 by '{lead_speaker}' (20-40 words), Turn 2 by '{co_speaker}' (15-25 words), 35 to 65 words total):
{{
  "summary": "1-2 sentence neutral card summary (30-50 words) built strictly from the facts",
{deeper_block}
  "turns": [
    {{"speaker": "{lead_speaker}", "purpose": "lead", "fact_refs": ["F1"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "takeaway", "fact_refs": ["F2"], "text": "..."}}
  ]
}}"""
    if fmt_key == "deep_dive":
        return f"""Return ONLY valid JSON of this exact shape (5 to 6 turns total, 150 to 210 words across all turns):
{{
  "summary": "1-2 sentence neutral card summary (30-50 words) built strictly from the facts",
{deeper_block}
  "turns": [
    {{"speaker": "{lead_speaker}", "purpose": "lead", "fact_refs": ["F1"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "question", "fact_refs": ["F2"], "text": "..."}},
    {{"speaker": "{lead_speaker}", "purpose": "context", "fact_refs": ["F2", "F3"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "implication", "fact_refs": ["F3"], "text": "..."}},
    {{"speaker": "{lead_speaker}", "purpose": "takeaway", "fact_refs": ["F1", "F3"], "text": "..."}}
  ]
}}"""
    if fmt_key == "pushback_debate":
        return f"""Return ONLY valid JSON of this exact shape (4 to 5 turns total, 110 to 160 words across all turns):
{{
  "summary": "1-2 sentence neutral card summary (30-50 words) built strictly from the facts",
{deeper_block}
  "turns": [
    {{"speaker": "{lead_speaker}", "purpose": "lead", "fact_refs": ["F1"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "reaction", "fact_refs": ["F2"], "text": "..."}},
    {{"speaker": "{lead_speaker}", "purpose": "context", "fact_refs": ["F2", "F3"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "takeaway", "fact_refs": ["F3"], "text": "..."}}
  ]
}}"""
    return f"""Return ONLY valid JSON of this exact shape (2 to 5 turns total, 35 to 140 words across all turns):
{{
  "summary": "1-2 sentence neutral card summary (30-50 words) built strictly from the facts",
{deeper_block}
  "turns": [
    {{"speaker": "{lead_speaker}", "purpose": "lead", "fact_refs": ["F1"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "reaction", "fact_refs": ["F2"], "text": "..."}},
    {{"speaker": "{lead_speaker}", "purpose": "context", "fact_refs": ["F2", "F3"], "text": "..."}},
    {{"speaker": "{co_speaker}", "purpose": "takeaway", "fact_refs": ["F3"], "text": "..."}}
  ]
}}"""


def _prepare_story_context(
    cfg,
    story: dict,
    hosts: tuple[str, str],
    *,
    previous_story: dict | None = None,
    previous_format: str | None = None,
    previous_dialogue: StoryDialogue | None = None,
    day: str | None = None,
    recent_headlines: list[dict] | None = None,
) -> dict:
    """Compute brief, format, transition, cache path, and prompt inputs for one story."""
    brief = build_story_brief(story)
    prev_title = _clean((previous_story or {}).get("title") or (previous_story or {}).get("headline") or "")
    prev_lead = _extract_prev_lead(previous_story, previous_dialogue)
    if day:
        fmt_key, fmt_desc = select_story_format(
            brief["section"], brief["rank"], sober=brief["sober"], previous_format=previous_format, day=day,
        )
    else:
        fmt_key, fmt_desc = select_story_format(
            brief["section"], brief["rank"], sober=brief["sober"], previous_format=previous_format,
        )
    fmt_desc = fmt_desc.format(a=hosts[0], b=hosts[1])
    prior_match = _find_prior_coverage(brief["headline"], recent_headlines)
    cache_path = _dialogue_cache_path(cfg, brief, hosts, fmt_key, prev_title=prev_title, prev_lead=prev_lead)
    if brief["sober"]:
        tag_instruction = (
            "Do NOT use any bracketed voice tags ([laugh], [chuckle], etc.) because this is a sober or serious news section. "
            "Express gravity and warmth through restrained, thoughtful phrasing and crisp pauses."
        )
    elif _is_mlx_backend():
        tag_instruction = (
            "Do NOT use any bracketed voice tags ([laugh], [chuckle], [sigh], [gasp], etc.). "
            "Convey warmth, surprise, skepticism, or dry humor strictly through natural spoken phrasing, "
            "contractions, rhetorical questions, em-dashes, and varied sentence rhythm."
        )
    else:
        tag_instruction = (
            "Paralinguistic voice tags ([chuckle], [laugh], [sigh], [gasp]) are strictly OPTIONAL and must be used VERY SPARINGLY. "
            "Most stories (over 80%) should have ZERO tags. "
            "CRITICAL: Do NOT put an emotion tag at the beginning of Turn 2's response to a headline. "
            "Only include at most 1 tag mid-sentence or in the closing turn if genuinely amusing or ironic."
        )
    lead_instruction = select_story_lead(brief, hosts)
    lead_speaker = "a" if lead_instruction.startswith(f"Lead Host: {hosts[0]}") else "b"
    co_speaker = "b" if lead_speaker == "a" else "a"
    angle_lens = _ANGLE_LENS.get(topics.base_section(brief.get("section") or "top"), _ANGLE_LENS["top"])
    shared_terms = _shared_topic_terms(prev_title, brief["headline"]) if prev_title else []
    brief.update(story_format=fmt_key, shared_prev_terms=shared_terms, prev_lead=prev_lead)
    transition_instruction = _build_transition_instruction(brief, prev_title, prev_lead, shared_terms)
    if prior_match:
        transition_instruction += (
            f"\nMULTI-DAY CONTINUITY: This follows earlier Hark Daily coverage ('{prior_match['title'][:100]}'). "
            "Acknowledge that continuity naturally in your own words without stock phrasing or temporal words like 'yesterday' or 'last night'."
        )
    shape_instruction = _dialogue_shape_instruction(fmt_key, hosts, lead_speaker, co_speaker)
    user_payload = {
        "section": brief["section_title"], "rank": brief["rank"], "story_format": fmt_key,
        "tone": brief["tone"], "source": brief["source"], "headline": brief["headline"], "facts": brief["facts"],
        **({"more_facts": brief["extra_facts"]} if brief.get("extra_facts") else {}),
        **({"previous_story_headline": prev_title[:120]} if prev_title else {}),
        **({"prior_coverage_headline": prior_match["title"][:120]} if prior_match else {}),
    }
    return {
        "story": story,
        "brief": brief,
        "prev_title": prev_title,
        "prev_lead": prev_lead,
        "fmt_key": fmt_key,
        "fmt_desc": fmt_desc,
        "cache_path": cache_path,
        "tag_instruction": tag_instruction,
        "lead_instruction": lead_instruction,
        "lead_speaker": lead_speaker,
        "co_speaker": co_speaker,
        "angle_lens": angle_lens,
        "transition_instruction": transition_instruction,
        "shape_instruction": shape_instruction,
        "user_payload": user_payload,
        "prior_match": prior_match,
    }


def _load_cached_dialogue(ctx: dict, hosts: tuple[str, str], *, force: bool) -> StoryDialogue | None:
    cache_path = ctx["cache_path"]
    if force or not cache_path or not cache_path.is_file():
        return None
    brief = ctx["brief"]
    try:
        cached = json.loads(cache_path.read_text(encoding="utf-8"))
        brief["prev_lead"] = ctx["prev_lead"]
        turns = validate_story_dialogue(cached.get("turns"), brief, hosts)
        if turns:
            return _story_dialogue_obj(
                brief, turns, summary=_clean(cached.get("summary") or brief["summary"]),
                writer=str(cached.get("writer") or "cached"),
                story_format=str(cached.get("story_format") or ctx["fmt_key"]),
                deeper=validate_deeper(cached.get("deeper")),
            )
    except Exception:
        pass
    return None


def generate_story_dialogue(
    cfg,
    story: dict,
    hosts: tuple[str, str] = ("Vatzy", "Mina"),
    *,
    client: httpx.Client | None = None,
    force: bool = False,
    sleep=time.sleep,
    previous_story: dict | None = None,
    previous_format: str | None = None,
    previous_dialogue: StoryDialogue | None = None,
    day: str | None = None,
    recent_headlines: list[dict] | None = None,
) -> StoryDialogue:
    """Write a grounded two-host conversation for one story using Antigravity -> Groq -> Local -> Gemini -> fallback."""
    ctx = _prepare_story_context(
        cfg, story, hosts,
        previous_story=previous_story, previous_format=previous_format, previous_dialogue=previous_dialogue,
        day=day, recent_headlines=recent_headlines,
    )
    cached = _load_cached_dialogue(ctx, hosts, force=force)
    if cached is not None:
        return cached

    models = llm.ai_provider_chain(cfg, bin_lookup=_resolve_agy_bin)
    if not models:
        return fallback_story_dialogue(story, hosts)

    brief = ctx["brief"]
    fmt_key = ctx["fmt_key"]
    sys_prompt = STORY_DIALOGUE_PROMPT.format(
        a=hosts[0], b=hosts[1], source=brief["source"], tag_instruction=ctx["tag_instruction"],
        lead_instruction=ctx["lead_instruction"],
        format_instruction=f"{ctx['fmt_desc']}\n- Category Angle ({brief['section_title']}): {ctx['angle_lens']}",
        transition_instruction=ctx["transition_instruction"],
        lead_speaker=ctx["lead_speaker"], co_speaker=ctx["co_speaker"],
        shape_instruction=ctx["shape_instruction"],
    )

    own = client is None
    client = client or httpx.Client(timeout=60)
    try:
        for model, url, token, provider in models:
            messages = [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": json.dumps(ctx["user_payload"], ensure_ascii=False)},
            ]
            for attempt in range(2):
                try:
                    content = llm.generate_chat_text(
                        client, model=model, url=url, token=token, provider=provider,
                        messages=messages, temperature=0.78 if attempt == 0 else 0.45,
                        max_tokens=1100, cli_timeout=45.0, bin_lookup=_resolve_agy_bin,
                        on_rate_limit=lambda resp: max(llm.retry_after(resp), 3.0),
                    )
                    data = parse_story_dialogue_payload(content, hosts)
                    if not isinstance(data, dict):
                        raise ValueError("response is not a JSON object")
                    turns = validate_story_dialogue(data, brief, hosts)
                    if not turns:
                        if attempt == 0:
                            messages.append({"role": "assistant", "content": content})
                            messages.append({
                                "role": "user",
                                "content": (
                                    "Repair the JSON: ensure valid turns adhering to the format. "
                                    "CRITICAL: Turn 1 MUST explicitly name the specific subject entity from the headline "
                                    "instead of vague references like 'the series' or 'the company'. "
                                    "Keep each sentence under 20 words, no dashes or special characters, and valid fact_refs."
                                ),
                            })
                            continue
                        break
                    result = _story_dialogue_obj(
                        brief, turns, summary=_clean(data.get("summary") or brief["summary"]),
                        writer=model, story_format=fmt_key,
                        deeper=validate_deeper(data.get("deeper")),
                    )
                    _write_dialogue_cache(ctx["cache_path"], result)
                    return result
                except llm._RetryAfterSignal as sig:
                    if sig.delay <= 35 and attempt == 0:
                        log.warning("%s rate limit hit (429) during story dialogue. Backing off for %.1fs...", provider, sig.delay)
                        sleep(sig.delay)
                        continue
                    break
                except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, RuntimeError, subprocess.SubprocessError) as exc:
                    log.debug("story dialogue %s (%s) attempt %d failed: %s", provider, model, attempt + 1, exc)
                    continue
    finally:
        if own:
            client.close()

    log.warning("All %d LLM provider(s) failed for story dialogue (%s); using grounded fallback.",
                len(models), brief.get("story_id") or "")
    return fallback_story_dialogue(story, hosts)


def _extract_batch_entries(raw: str, batch_ids: list[str]) -> dict[str, dict]:
    """Extract per-story dialogue objects from batched JSON output."""
    parsed = json.loads(llm.extract_json_text(raw))
    if isinstance(parsed, dict) and isinstance(parsed.get("stories"), dict):
        parsed = parsed["stories"]
    if isinstance(parsed, dict) and isinstance(parsed.get("stories"), list):
        parsed = parsed["stories"]
    if isinstance(parsed, list):
        mapped: dict[str, dict] = {}
        for idx, item in enumerate(parsed):
            if not isinstance(item, dict):
                continue
            sid = str(item.get("story_id") or (batch_ids[idx] if idx < len(batch_ids) else ""))
            if sid:
                mapped[sid] = item
        return mapped
    if isinstance(parsed, dict):
        return {str(k): v for k, v in parsed.items() if isinstance(v, dict)}
    raise ValueError("batched story dialogue response is not a JSON object or list")


def generate_section_dialogues(
    cfg,
    stories: list[dict],
    hosts: tuple[str, str] = ("Vatzy", "Mina"),
    *,
    client: httpx.Client | None = None,
    force: bool = False,
    sleep=time.sleep,
    initial_previous_story: dict | None = None,
    batch_size: int = 5,
    day: str | None = None,
    recent_headlines: list[dict] | None = None,
) -> list[StoryDialogue]:
    """Generate dialogues for a section's stories in minimal batched LLM calls with per-story fallback."""
    if not stories:
        return []

    results: list[StoryDialogue | None] = [None] * len(stories)
    contexts: list[dict] = []
    uncached_indices: list[int] = []

    prev_story = initial_previous_story
    prev_fmt: str | None = None
    prev_diag: StoryDialogue | None = None

    for idx, story in enumerate(stories):
        ctx = _prepare_story_context(
            cfg, story, hosts,
            previous_story=prev_story, previous_format=prev_fmt, previous_dialogue=prev_diag,
            day=day, recent_headlines=recent_headlines,
        )
        contexts.append(ctx)
        cached = _load_cached_dialogue(ctx, hosts, force=force)
        if cached is not None:
            results[idx] = cached
            prev_diag = cached
        else:
            uncached_indices.append(idx)
            prev_diag = None
        prev_story = story
        prev_fmt = ctx["fmt_key"]

    if not uncached_indices:
        return [r for r in results if r is not None]

    models = llm.ai_provider_chain(cfg, bin_lookup=_resolve_agy_bin)
    if not models:
        for idx in uncached_indices:
            results[idx] = fallback_story_dialogue(stories[idx], hosts)
        return [r for r in results if r is not None]

    sys_prompt = BATCH_STORY_DIALOGUE_PROMPT.format(a=hosts[0], b=hosts[1])
    own = client is None
    client = client or httpx.Client(timeout=90)
    try:
        step = max(1, int(batch_size))
        for start in range(0, len(uncached_indices), step):
            chunk = uncached_indices[start : start + step]
            if len(chunk) == 1:
                idx = chunk[0]
                p_story = stories[idx - 1] if idx > 0 else initial_previous_story
                p_fmt = contexts[idx - 1]["fmt_key"] if idx > 0 else None
                p_diag = results[idx - 1] if idx > 0 else None
                results[idx] = generate_story_dialogue(
                    cfg, stories[idx], hosts, client=client, force=force, sleep=sleep,
                    previous_story=p_story, previous_format=p_fmt, previous_dialogue=p_diag,
                )
                continue

            batch_ids = [f"{contexts[idx]['brief']['story_id']}#{idx}" if sum(
                1 for j in chunk if contexts[j]["brief"]["story_id"] == contexts[idx]["brief"]["story_id"]
            ) > 1 else contexts[idx]["brief"]["story_id"] for idx in chunk]

            payload_stories = []
            for idx, bid in zip(chunk, batch_ids):
                c = contexts[idx]
                b = c["brief"]
                payload_stories.append({
                    "story_id": bid,
                    "section": b["section_title"],
                    "rank": b["rank"],
                    "story_format": c["fmt_key"],
                    "lead_instruction": c["lead_instruction"],
                    "format_instruction": f"{c['fmt_desc']} | Category Angle ({b['section_title']}): {c['angle_lens']}",
                    "transition_instruction": c["transition_instruction"],
                    "tag_instruction": c["tag_instruction"],
                    "shape_rule": c["shape_instruction"],
                    "tone": b["tone"],
                    "source": b["source"],
                    "headline": b["headline"],
                    "facts": b["facts"],
                    **({"more_facts": b["extra_facts"]} if b.get("extra_facts") else {}),
                    **({"previous_story_headline": c["prev_title"][:120]} if c["prev_title"] else {}),
                    **({"prior_coverage_headline": c["prior_match"]["title"][:120]} if c.get("prior_match") else {}),
                })

            messages = [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": json.dumps({"stories": payload_stories}, ensure_ascii=False)},
            ]
            entries_by_id: dict[str, dict] = {}
            used_model = ""
            for model, url, token, provider in models:
                for attempt in range(2):
                    try:
                        raw = llm.generate_chat_text(
                            client, model=model, url=url, token=token, provider=provider,
                            messages=messages, temperature=0.78 if attempt == 0 else 0.45,
                            max_tokens=min(4800, 950 * len(chunk)),
                            cli_timeout=max(60.0, min(150.0, 25.0 * len(chunk))),
                            bin_lookup=_resolve_agy_bin,
                            on_rate_limit=lambda resp: max(llm.retry_after(resp), 3.0),
                        )
                        entries_by_id = _extract_batch_entries(raw, batch_ids)
                        used_model = model
                        break
                    except llm._RetryAfterSignal as sig:
                        if sig.delay <= 35 and attempt == 0:
                            log.warning("%s rate limit hit (429) during batched dialogue. Backing off %.1fs...", provider, sig.delay)
                            sleep(sig.delay)
                            continue
                        break
                    except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, RuntimeError, subprocess.SubprocessError) as exc:
                        log.warning("Batched story dialogue %s (%s) attempt %d failed: %s", provider, model, attempt + 1, exc)
                        if provider == "AntigravityCLI" and attempt == 0 and "empty conversation id" in str(exc).lower():
                            sleep(2.0)
                            continue
                        break
                if entries_by_id:
                    break

            for idx, bid in zip(chunk, batch_ids):
                c = contexts[idx]
                b = c["brief"]
                p_story = stories[idx - 1] if idx > 0 else initial_previous_story
                p_fmt = contexts[idx - 1]["fmt_key"] if idx > 0 else None
                p_diag = results[idx - 1] if idx > 0 else None
                actual_prev_lead = _extract_prev_lead(p_story, p_diag)
                b["prev_lead"] = actual_prev_lead
                cache_path = _dialogue_cache_path(
                    cfg, b, hosts, c["fmt_key"], prev_title=c["prev_title"], prev_lead=actual_prev_lead,
                )
                entry = entries_by_id.get(bid)
                turns = validate_story_dialogue(entry, b, hosts) if isinstance(entry, dict) else None
                if turns:
                    dlg = _story_dialogue_obj(
                        b, turns, summary=_clean(entry.get("summary") or b["summary"]),
                        writer=used_model, story_format=c["fmt_key"],
                        deeper=validate_deeper(entry.get("deeper")),
                    )
                    _write_dialogue_cache(cache_path, dlg)
                    results[idx] = dlg
                else:
                    results[idx] = generate_story_dialogue(
                        cfg, stories[idx], hosts, client=client, force=True, sleep=sleep,
                        previous_story=p_story, previous_format=p_fmt, previous_dialogue=p_diag,
                        day=day, recent_headlines=recent_headlines,
                    )
    finally:
        if own:
            client.close()

    return [r if r is not None else fallback_story_dialogue(stories[i], hosts) for i, r in enumerate(results)]


def _write_dialogue_cache(cache_path: Path | None, result: StoryDialogue) -> None:
    if not cache_path:
        return
    try:
        cache_path.write_text(json.dumps({
            "story_id": result.story_id, "section": result.section, "headline": result.headline,
            "summary": result.summary, "writer": result.writer, "story_format": result.story_format,
            "deeper": result.deeper,
            "turns": [{"speaker": "a" if t.speaker == 0 else "b", "purpose": t.purpose,
                       "fact_refs": t.fact_refs, "text": t.text} for t in result.turns],
        }, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def format_dialogue_transcript(turns: list[DialogueTurn], hosts: tuple[str, str] = ("Vatzy", "Mina")) -> str:
    """Format two-host turns as speaker-labeled lines for ``story_audio.script`` and the UI teleprompter."""
    lines: list[str] = []
    for t in turns:
        speaker_name = hosts[t.speaker] if 0 <= t.speaker < len(hosts) else hosts[0]
        clean_turn = strip_speaker_prefix(t.text, hosts)
        clean_line = voice_normalize(strip_tags(clean_turn), preserve_tags=False)
        if clean_line:
            lines.append(f"[{speaker_name}] {clean_line}")
    return "\n".join(lines)


def stitch_turn_audio(
    raw_turns: list[tuple[bytes, float, float]],
    sr: int = SAMPLE_RATE,
) -> tuple[bytes, float, list[tuple[float, float]]]:
    """Decode each turn's audio bytes, stitch seamlessly, master to -16 LUFS, and encode to MP3."""
    decoded = [(audio.decode_audio(raw_bytes, sr=sr, fallback_duration=dur or 1.2), pause_after)
               for raw_bytes, dur, pause_after in raw_turns]
    has_real_container = any(
        raw and (
            (raw[:4] == b"RIFF" and b"WAVE" in raw[:16])
            or raw[:3] == b"ID3"
            or (len(raw) > 2 and raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0)
        )
        for raw, _, _ in raw_turns
    )
    if has_real_container:
        combined, marks = audio.stitch_turns(
            decoded, sr=sr, room_tone=True, soft_limit=False, pad_start=0.025, pad_end=0.085,
        )
        combined = audio.master_broadcast(combined, sr=sr)
    else:
        combined, marks = audio.stitch_turns(decoded, sr=sr)
    return audio.encode_mp3(combined, sr=sr), round(combined.size / sr, 3), marks


_TOPIC_VOICE_PROFILES: dict[str, tuple[tuple[float, float, float, float], tuple[float, float, float, float]]] = {
    # (pace, temperature, exaggeration, cfg_weight) for (speaker 0 / Matthew, speaker 1 / Kelly)
    "sober": ((0.88, 0.68, 0.35, 0.30), (0.91, 0.78, 0.52, 0.34)),
    "analytical": ((0.89, 0.70, 0.38, 0.31), (0.92, 0.82, 0.60, 0.36)),
    "upbeat": ((0.90, 0.72, 0.42, 0.32), (0.93, 0.85, 0.68, 0.38)),
}

_QWEN_TOPIC_VOICE_PROFILES: dict[str, tuple[tuple[str, float, float, float, float], tuple[str, float, float, float, float]]] = {
    # (style, pace, temperature, top_p, repetition_penalty) for (speaker 0 / Vatzy, speaker 1 / Mina)
    # Boost Vatzy slightly relative to his slower baseline; keep Mina at her existing pace.
    "sober": (("sober", 1.08, 0.54, 0.83, 1.32), ("sober", 0.99, 0.55, 0.84, 1.32)),
    "analytical": (("", 1.10, 0.58, 0.85, 1.35), ("", 1.02, 0.58, 0.85, 1.35)),
    "upbeat": (("", 1.12, 0.62, 0.86, 1.35), ("", 1.04, 0.62, 0.87, 1.35)),
    "energetic": (("", 1.14, 0.64, 0.87, 1.35), ("", 1.05, 0.65, 0.88, 1.35)),
}


def _is_mlx_backend() -> bool:
    return os.getenv("VOICE_BACKEND", "").strip().lower() in {"qwen3_mlx", "qwen3", "qwen", "mlx"}


def _topic_mood(section: str | None, *, headline: str = "", summary: str = "") -> tuple[str, bool]:
    base_sec = topics.base_section(section or "top")
    blob = f"{headline} {summary}".lower()
    is_sober = (base_sec in SOBER_SECTIONS) or any(kw in blob for kw in SOBER_KEYWORDS)
    if is_sober:
        return "sober", True
    if base_sec in {"markets", "science"}:
        return "analytical", False
    if base_sec == "sports":
        return "energetic", False
    if base_sec in {"ai", "tech", "entertainment"}:
        return "upbeat", False
    return "analytical", False


def topic_modulation_enabled() -> bool:
    """Enable topic-aware prosody when VOICE_TOPIC_MODULATION is on or standard non-Turbo is active."""
    raw = os.getenv("VOICE_TOPIC_MODULATION", "").strip().lower()
    if raw:
        return raw in {"1", "true", "yes", "on"}
    if _is_mlx_backend():
        return True
    variant = os.getenv("CHATTERBOX_VARIANT", "standard").strip().lower()
    return variant in {"standard", "non-turbo", "non_turbo", "nonturbo", "base", "chatterbox"}


def voice_profile_for_turn(
    section: str | None,
    speaker: int,
    *,
    headline: str = "",
    summary: str = "",
    purpose: str = "",
    word_count: int = 10,
) -> dict[str, float | str]:
    """Return topic- and speaker-modulated voice controls for Qwen3-TTS MLX or Chatterbox."""
    mood, is_sober = _topic_mood(section, headline=headline, summary=summary)
    idx = 0 if speaker == 0 else 1

    if _is_mlx_backend():
        style, pace, temp, top_p, rp = _QWEN_TOPIC_VOICE_PROFILES[mood][idx]
        if purpose == "reaction" and word_count <= 4 and not is_sober:
            pace = round(min(1.16, pace + 0.02), 2)
            temp = round(min(0.70, temp + 0.04), 2)
        elif purpose == "question" and not is_sober:
            temp = round(min(0.68, temp + 0.02), 2)
        return {
            "pace": pace,
            "temperature": temp,
            "top_p": top_p,
            "repetition_penalty": rp,
            "style": style,
            "exaggeration": 0.5,
            "cfg_weight": 0.35,
        }

    cb_mood = "upbeat" if mood == "energetic" else mood
    pace, temp, exag, cfg_w = _TOPIC_VOICE_PROFILES[cb_mood][idx]
    if purpose == "reaction" and word_count <= 4 and not is_sober:
        pace = round(min(0.93, pace + 0.01), 2)
        exag = round(min(0.75, exag + 0.06), 2)
        temp = round(min(0.88, temp + 0.02), 2)
    return {
        "pace": pace,
        "temperature": temp,
        "exaggeration": exag,
        "cfg_weight": cfg_w,
    }


def effective_turn_pause(
    turn: DialogueTurn,
    next_turn: DialogueTurn | None,
    *,
    section: str,
    headline: str = "",
    summary: str = "",
) -> float:
    """Compute organic inter-turn pause for Qwen3-TTS MLX, preserving Chatterbox pauses otherwise."""
    if not _is_mlx_backend() or next_turn is None:
        return turn.pause_after
    mood, is_sober = _topic_mood(section, headline=headline, summary=summary)
    next_words = len(strip_tags(next_turn.text).split())
    if turn.speaker == next_turn.speaker:
        base = 0.20 if is_sober else 0.15
    elif next_turn.purpose == "reaction" or next_words <= 4:
        base = 0.18 if is_sober else 0.11
    elif turn.purpose == "reaction":
        base = 0.20 if is_sober else 0.14
    elif turn.purpose == "question":
        base = 0.32 if is_sober else (0.27 if mood == "analytical" else 0.24)
    else:
        base = {"sober": 0.29, "analytical": 0.23, "upbeat": 0.20, "energetic": 0.18}[mood]

    digest = hashlib.sha1(turn.text.encode("utf-8")).digest()
    jitter = ((digest[0] / 255.0) - 0.5) * 0.04  # [-0.02, +0.02]
    return round(max(0.08, base + jitter), 3)


def _turn_synthesis_spec(
    dialogue: StoryDialogue,
    turn: DialogueTurn,
    host_voices: tuple[str, str],
    hosts_tuple: tuple[str, str],
    use_modulation: bool,
    backend_tag: str,
) -> tuple[str, str, float, float, dict[str, float | str], str]:
    """Compute ``(voice_id, spoken_text, pace, temp, extra_kwargs, sha256_key)`` for one turn."""
    voice_id = host_voices[turn.speaker]
    spoken_text = strip_speaker_prefix(turn.text, hosts_tuple) or _clean(turn.text)
    word_count = len(strip_tags(spoken_text).split())

    if use_modulation:
        profile = voice_profile_for_turn(
            dialogue.section,
            turn.speaker,
            headline=dialogue.headline,
            summary=dialogue.summary,
            purpose=turn.purpose,
            word_count=word_count,
        )
        turn_pace = float(profile["pace"])
        turn_temp = float(profile["temperature"])
        if _is_mlx_backend():
            extra_kwargs: dict[str, float | str] = {
                "top_p": float(profile["top_p"]),
                "repetition_penalty": float(profile["repetition_penalty"]),
            }
            style = str(profile.get("style") or "")
            if style:
                extra_kwargs["style"] = style
            cache_tag = (
                f"wav|{backend_tag}|{voice_id}|{style}|{turn_pace:.2f}|{turn_temp:.2f}|"
                f"{extra_kwargs['top_p']:.2f}|{extra_kwargs['repetition_penalty']:.2f}|{spoken_text}"
            )
        else:
            extra_kwargs = {
                "exaggeration": float(profile["exaggeration"]),
                "cfg_weight": float(profile["cfg_weight"]),
            }
            cache_tag = (
                f"wav|{backend_tag}|{voice_id}|{turn_pace:.2f}|{turn_temp:.2f}|"
                f"{extra_kwargs['exaggeration']:.2f}|{extra_kwargs['cfg_weight']:.2f}|{spoken_text}"
            )
    else:
        turn_pace, turn_temp = (1.0, 0.72) if _is_mlx_backend() else ((0.93, 0.82) if turn.speaker == 0 else (0.97, 0.88))
        if turn.purpose == "reaction" and word_count <= 4:
            turn_pace, turn_temp = (1.02, 0.78) if _is_mlx_backend() else (0.98, 0.90)
        extra_kwargs = {}
        cache_tag = f"wav|{backend_tag}|{voice_id}|{turn_pace:.2f}|{turn_temp:.2f}|{spoken_text}"

    key = hashlib.sha256(cache_tag.encode("utf-8")).hexdigest()[:16]
    return voice_id, spoken_text, turn_pace, turn_temp, extra_kwargs, key


async def prefetch_section_turn_audio(
    http: httpx.AsyncClient,
    base: str,
    dialogues: list[StoryDialogue],
    host_voices: tuple[str, str],
    *,
    cache_dir: Path | None = None,
    batch_size: int | None = None,
) -> int:
    """Batch-synthesize uncached turns across a section grouped by speaker & prosody to saturate MLX GPU."""
    from . import storypack

    if not cache_dir or not dialogues:
        return 0
    batch_on = _is_mlx_backend() or os.getenv("VOICE_BATCH_SYNTH", "").strip().lower() in {"1", "true", "yes", "on"}
    if not batch_on:
        return 0

    turn_cache = Path(cache_dir) / "podcast_turns"
    turn_cache.mkdir(parents=True, exist_ok=True)
    host_names = tuple(v.split("_", 1)[0].strip().capitalize() for v in host_voices[:2] if v and isinstance(v, str))
    hosts_tuple = (host_names[0], host_names[1]) if len(host_names) >= 2 else ("Vatzy", "Mina")
    use_modulation = topic_modulation_enabled()
    backend_tag = "qwen3_mlx_v3" if _is_mlx_backend() else (os.getenv("CHATTERBOX_VARIANT", "standard").strip().lower() or "standard")
    cap = max(1, int(batch_size or os.getenv("QWEN_TTS_BATCH_SIZE", "6")))

    groups: dict[tuple, list[tuple[str, str]]] = {}
    seen_keys: set[str] = set()
    for dialogue in dialogues:
        for turn in dialogue.turns:
            voice_id, spoken_text, turn_pace, turn_temp, extra_kwargs, key = _turn_synthesis_spec(
                dialogue, turn, host_voices, hosts_tuple, use_modulation, backend_tag,
            )
            if key in seen_keys:
                continue
            seen_keys.add(key)
            if (turn_cache / f"{key}.wav").is_file() and (turn_cache / f"{key}.json").is_file():
                continue
            style = str(extra_kwargs.get("style") or "")
            top_p = round(float(extra_kwargs["top_p"]), 2) if "top_p" in extra_kwargs else None
            rp = round(float(extra_kwargs["repetition_penalty"]), 2) if "repetition_penalty" in extra_kwargs else None
            gkey = (voice_id, style, round(turn_pace, 2), round(turn_temp, 2), top_p, rp)
            groups.setdefault(gkey, []).append((key, spoken_text))

    generated = 0
    for (voice_id, style, turn_pace, turn_temp, top_p, rp), items in groups.items():
        for start in range(0, len(items), cap):
            chunk = items[start : start + cap]
            batch_kwargs: dict[str, float | str] = {}
            if top_p is not None:
                batch_kwargs["top_p"] = top_p
            if rp is not None:
                batch_kwargs["repetition_penalty"] = rp
            if style:
                batch_kwargs["style"] = style
            results = await storypack.synthesise_batch(
                http,
                base,
                [txt for _, txt in chunk],
                voice_id,
                fmt="wav",
                pace=turn_pace,
                temperature=turn_temp,
                **batch_kwargs,
            )
            for (key, _), (raw_audio, seconds) in zip(chunk, results):
                if not raw_audio:
                    continue
                try:
                    (turn_cache / f"{key}.wav").write_bytes(raw_audio)
                    (turn_cache / f"{key}.json").write_text(
                        json.dumps({
                            "duration": seconds, "voice": voice_id, "style": style,
                            "pace": turn_pace, "temp": turn_temp, "top_p": top_p, "rp": rp,
                        }),
                        encoding="utf-8",
                    )
                    generated += 1
                except Exception:
                    pass
    return generated


async def synthesise_story_dialogue(
    http: httpx.AsyncClient,
    base: str,
    dialogue: StoryDialogue,
    host_voices: tuple[str, str],
    *,
    cache_dir: Path | None = None,
) -> tuple[bytes, float, list[tuple[float, float]]]:
    """Synthesize each turn of a StoryDialogue, cache per-turn WAVs, and stitch via PCM."""
    from . import storypack

    turn_cache: Path | None = None
    if cache_dir:
        turn_cache = Path(cache_dir) / "podcast_turns"
        turn_cache.mkdir(parents=True, exist_ok=True)

    host_names = tuple(v.split("_", 1)[0].strip().capitalize() for v in host_voices[:2] if v and isinstance(v, str))
    hosts_tuple = (host_names[0], host_names[1]) if len(host_names) >= 2 else ("Vatzy", "Mina")
    use_modulation = topic_modulation_enabled()
    backend_tag = "qwen3_mlx_v3" if _is_mlx_backend() else (os.getenv("CHATTERBOX_VARIANT", "standard").strip().lower() or "standard")

    raw_turns: list[tuple[bytes, float, float]] = []
    for idx, turn in enumerate(dialogue.turns):
        next_turn = dialogue.turns[idx + 1] if idx + 1 < len(dialogue.turns) else None
        pause_after = effective_turn_pause(
            turn, next_turn, section=dialogue.section, headline=dialogue.headline, summary=dialogue.summary,
        )
        voice_id, spoken_text, turn_pace, turn_temp, extra_kwargs, key = _turn_synthesis_spec(
            dialogue, turn, host_voices, hosts_tuple, use_modulation, backend_tag,
        )
        cached_wav = turn_cache / f"{key}.wav" if turn_cache else None
        cached_meta = turn_cache / f"{key}.json" if turn_cache else None

        if cached_wav and cached_wav.is_file() and cached_meta and cached_meta.is_file():
            try:
                raw_audio = cached_wav.read_bytes()
                seconds = float(json.loads(cached_meta.read_text(encoding="utf-8")).get("duration") or 1.2)
                raw_turns.append((raw_audio, seconds, pause_after))
                continue
            except Exception:
                pass

        raw_audio, seconds = await storypack.synthesise(
            http, base, spoken_text, voice_id, pace=turn_pace, temperature=turn_temp, fmt="wav", **extra_kwargs,
        )
        if cached_wav and cached_meta:
            try:
                cached_wav.write_bytes(raw_audio)
                cached_meta.write_text(json.dumps({
                    "duration": seconds, "voice": voice_id, "pace": turn_pace, "temp": turn_temp,
                }), encoding="utf-8")
            except Exception:
                pass
        raw_turns.append((raw_audio, seconds, pause_after))

    return await asyncio.to_thread(stitch_turn_audio, raw_turns)
