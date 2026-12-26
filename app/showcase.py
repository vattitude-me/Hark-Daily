"""Public showcase manifest and bundled landing sample generation."""
from __future__ import annotations

import json
import logging
import shutil
import subprocess
import tempfile
from pathlib import Path

import httpx

from . import topics
from .pack_ops import DEFAULT_VOICE, VOICES, voice_name
from .summarizer import strip_headline_and_filler

log = logging.getLogger(__name__)

SHOWCASE_KEY = "showcase/sample.json"
SHOWCASE_SECTIONS: tuple[str, ...] = ("top",)
SHOWCASE_PER_SECTION = 2
OUTRO_KEY = "outro"

SAMPLE_BUNDLE_DIR = "web/sample"
SAMPLE_BUNDLE_AUDIO = "sample.mp3"


def showcase_key(voice: str) -> str:
    """Storage object key for a narrator's public landing sample manifest."""
    return f"showcase/sample-{voice}.json"


def showcase_payload(
    rows: list[dict],
    notes: list[dict],
    url_for,
    *,
    day: str,
    voice: str | None = None,
    sections: tuple[str, ...] = SHOWCASE_SECTIONS,
    per_section: int = SHOWCASE_PER_SECTION,
) -> dict:
    """Build the public landing sample payload with running clip timeline and chapters."""
    note_by_key = {n["note_key"]: n for n in notes if not voice or n.get("voice") == voice}
    by_section: dict[str, list[dict]] = {}
    for row in rows:
        if voice and row.get("voice") != voice:
            continue
        by_section.setdefault(row["section"], []).append(row)

    clips: list[dict] = []
    chapters: list[dict] = []
    stories: list[dict] = []
    counts: dict[str, int] = {}
    cursor = 0.0

    def add(duration: float, cid: str, kind: str, title: str, path: str) -> tuple[float, float]:
        nonlocal cursor
        start, end = cursor, cursor + duration
        clips.append({"url": url_for(path), "duration": round(duration, 3),
                      "start": round(start, 3), "end": round(end, 3)})
        chapters.append({"id": cid, "kind": kind, "title": title,
                         "start": round(start, 3), "end": round(end, 3)})
        cursor = end
        return start, end

    greeting = note_by_key.get("greeting_morning")
    if greeting:
        add(float(greeting.get("duration") or 0), "greeting", "note",
            greeting.get("text") or "Good morning.", greeting["audio_path"])

    for key in sections:
        chosen = sorted(by_section.get(key, []), key=lambda r: r.get("rank", 0))[:per_section]
        if not chosen:
            continue
        intro = note_by_key.get(f"intro_{key}")
        if intro:
            add(float(intro.get("duration") or 0), f"intro-{key}", "note",
                intro.get("text") or "", intro["audio_path"])
        for row in chosen:
            cid = f"{key}-{row['rank']}"
            start, end = add(float(row.get("duration") or 0), cid, "story",
                             row.get("title") or "", row["audio_path"])
            stories.append({
                "id": cid, "section": key, "headline": row.get("title") or "",
                "summary": row.get("summary") or strip_headline_and_filler(row.get("title") or "", row.get("script") or ""),
                "source": row.get("source") or "",
                "url": row.get("url") or "", "image": row.get("image") or "",
                "start": round(start, 3), "end": round(end, 3),
            })
            counts[key] = counts.get(key, 0) + 1

    outro = note_by_key.get(OUTRO_KEY)
    if outro:
        add(float(outro.get("duration") or 0), OUTRO_KEY, "note",
            outro.get("text") or "", outro["audio_path"])

    return {
        "date": day,
        "rows": rows,
        "notes": notes,
        "briefing": {
            "date": day,
            "title": "Your briefing",
            "voice": {"id": voice or DEFAULT_VOICE, "name": voice_name(voice),
                      "gender": (VOICES.get(voice or "") or {}).get("gender", "")},
            "duration": round(cursor, 2),
            "audio_url": "",
            "clips": clips,
            "chapters": chapters,
            "stories": stories,
            "sections": [{"key": k, "title": topics.ALL_SECTIONS[k]["title"], "count": n}
                         for k, n in counts.items()],
        },
    }


def _load_showcase_data(cfg, store, day: str | None, voice: str | None,
                        sections: tuple[str, ...], per_section: int) -> tuple[str, str, dict]:
    resolved_day = day or cfg.local_today()
    resolved_voice = voice or cfg.story_voice
    rows = store.select("story_audio", {"date": f"eq.{resolved_day}", "voice": f"eq.{resolved_voice}"})
    notes = store.select("voice_notes", {"date": f"eq.{resolved_day}", "voice": f"eq.{resolved_voice}"})
    payload = showcase_payload(rows, notes, store.public_url, day=resolved_day, voice=resolved_voice,
                               sections=sections, per_section=per_section)
    return resolved_day, resolved_voice, payload


def _podcast_clips_for_edition(all_podcast: list[dict], edition: str, edition_sections: set[str]) -> list[dict]:
    """Filter podcast banter rows to those needed by a single regional edition."""
    regional_open = f"pod_open_{edition}"
    other_opens = {f"pod_open_{ed}" for ed in topics.EDITION_SECTIONS if ed != edition}
    out: list[dict] = []
    for clip in all_podcast:
        key = str(clip.get("clip_key") or "")
        if key == "podcast_ready" or key == "pod_closer_special" or key.startswith("pod_close_"):
            out.append(clip)
        elif key.startswith("pod_weekend_rewind_"):
            if key == f"pod_weekend_rewind_{edition}":
                out.append(clip)
        elif key.startswith(regional_open) and (len(key) == len(regional_open) or key[len(regional_open)] == "_"):
            out.append(clip)
        elif key.startswith("pod_open_"):
            if not any(key == op or key.startswith(f"{op}_") for op in other_opens):
                out.append(clip)
        elif key.startswith("pod_bridge_"):
            sec = key[len("pod_bridge_"):]
            if sec in edition_sections or sec in {topics.base_section(s) for s in edition_sections}:
                out.append(clip)
        elif key.startswith("pod_tease_"):
            sec = key[len("pod_tease_"):]
            if sec in edition_sections or sec in {topics.base_section(s) for s in edition_sections}:
                out.append(clip)
    return out


def edition_pack_payload(
    *,
    day: str,
    edition: str,
    all_rows: list[dict],
    all_notes: list[dict],
    all_podcast: list[dict],
    daily_poll: dict | None = None,
    push_teaser: str | None = None,
) -> dict:
    """Build a compact single-edition CDN manifest containing only that edition's rows."""
    sec_set = set(topics.EDITION_SECTIONS.get(edition, []))
    ed_rows = [r for r in all_rows if r.get("section") in sec_set]
    ed_podcast = _podcast_clips_for_edition(all_podcast, edition, sec_set)
    payload = {
        "date": day,
        "edition": edition,
        "story_audio": ed_rows,
        "voice_notes": all_notes,
        "podcast_clips": ed_podcast,
    }
    if daily_poll:
        payload["daily_poll"] = daily_poll
    if push_teaser:
        payload["push_teaser"] = push_teaser
    return payload


async def publish_showcase(
    cfg,
    store,
    *,
    day: str | None = None,
    voice: str | None = None,
    sections: tuple[str, ...] = SHOWCASE_SECTIONS,
    per_section: int = SHOWCASE_PER_SECTION,
    engagement_meta: dict | None = None,
    rows_meta: dict[tuple[str, int, str], dict] | None = None,
) -> dict:
    """Publish the public sample and compact per-edition CDN manifests for fast boot."""
    day, voice, payload = _load_showcase_data(cfg, store, day, voice, sections, per_section)
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    store.upload(showcase_key(voice), body, content_type="application/json", cache="max-age=300")
    if voice == (cfg.story_voices or (DEFAULT_VOICE,))[0]:
        store.upload(SHOWCASE_KEY, body, content_type="application/json", cache="max-age=300")
    try:
        all_rows = store.select("story_audio", {"date": f"eq.{day}"})
        all_notes = store.select("voice_notes", {"date": f"eq.{day}"})
        all_podcast = store.select("podcast_clips", {"date": f"eq.{day}"})
        allowed_voices = set(cfg.story_voices or ()) | ({voice} if voice else set())
        podcast_pair = "+".join(cfg.podcast_hosts) if getattr(cfg, "podcast_hosts", None) else ""
        allowed_hosts = allowed_voices | ({podcast_pair} if podcast_pair else set())
        if allowed_voices:
            filtered_rows = [r for r in all_rows if r.get("voice") in allowed_voices]
            if filtered_rows:
                all_rows = filtered_rows
            filtered_notes = [n for n in all_notes if n.get("voice") in allowed_voices]
            if filtered_notes:
                all_notes = filtered_notes
        if allowed_hosts:
            filtered_podcast = [p for p in all_podcast if p.get("hosts") in allowed_hosts]
            if filtered_podcast:
                all_podcast = filtered_podcast
        if rows_meta:
            merged_rows = []
            for r in all_rows:
                extra = rows_meta.get((r.get("section", ""), int(r.get("rank") or 0), r.get("voice", "")))
                if extra:
                    updated = dict(r)
                    for k, v in extra.items():
                        if v and not updated.get(k):
                            updated[k] = v
                    merged_rows.append(updated)
                else:
                    merged_rows.append(r)
            all_rows = merged_rows
        polls_by_ed = dict((engagement_meta or {}).get("daily_polls") or {})
        teasers_by_ed = dict((engagement_meta or {}).get("push_teasers") or {})
        if not polls_by_ed or not teasers_by_ed:
            try:
                for p in store.select("daily_polls", {"date": f"eq.{day}"}):
                    ed = str(p.get("edition") or "")
                    if ed and ed not in polls_by_ed and p.get("question") and p.get("options"):
                        polls_by_ed[ed] = {
                            "question": p["question"],
                            "options": p["options"],
                            "story_section": p.get("story_section"),
                            "story_rank": p.get("story_rank"),
                        }
                    if ed and ed not in teasers_by_ed and p.get("push_teaser"):
                        teasers_by_ed[ed] = p["push_teaser"]
            except Exception:
                pass
        if all_rows:
            pack_body = json.dumps(
                {"date": day, "story_audio": all_rows, "voice_notes": all_notes, "podcast_clips": all_podcast},
                ensure_ascii=False, separators=(",", ":"),
            ).encode()
            store.upload("showcase/pack.json", pack_body, content_type="application/json", cache="max-age=300")
            store.upload(f"showcase/pack-{day}.json", pack_body, content_type="application/json", cache="max-age=300")

            for ed in topics.EDITION_SECTIONS:
                ed_payload = edition_pack_payload(
                    day=day, edition=ed, all_rows=all_rows, all_notes=all_notes, all_podcast=all_podcast,
                    daily_poll=polls_by_ed.get(ed), push_teaser=teasers_by_ed.get(ed),
                )
                if ed_payload["story_audio"]:
                    ed_body = json.dumps(ed_payload, ensure_ascii=False, separators=(",", ":")).encode()
                    store.upload(f"showcase/pack-{ed}.json", ed_body, content_type="application/json", cache="max-age=300")
                    store.upload(f"showcase/pack-{ed}-{day}.json", ed_body, content_type="application/json", cache="max-age=300")

            # Publish compact recent-dates index so archive dropdown avoids DB round-trips.
            try:
                date_rows = store.select(
                    "story_audio",
                    {"select": "date,section", "order": "date.desc", "limit": "600"},
                )
                dates_all: set[str] = set()
                by_ed: dict[str, set[str]] = {ed: set() for ed in topics.EDITION_SECTIONS}
                for dr in date_rows:
                    d = dr.get("date")
                    sec = dr.get("section")
                    if not d:
                        continue
                    dates_all.add(d)
                    for ed, secs in topics.EDITION_SECTIONS.items():
                        if sec in secs:
                            by_ed[ed].add(d)
                dates_body = json.dumps(
                    {
                        "dates": sorted(dates_all, reverse=True),
                        "by_edition": {ed: sorted(ds, reverse=True) for ed, ds in by_ed.items()},
                    },
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode()
                store.upload("showcase/dates.json", dates_body, content_type="application/json", cache="max-age=300")
            except Exception as exc:  # noqa: BLE001
                log.debug("Could not publish showcase dates index: %s", exc)
    except Exception as exc:  # noqa: BLE001
        log.debug("Could not publish full guest pack manifest: %s", exc)
    log.info("Published the landing sample: %d clips, %.1fs",
             len(payload["briefing"]["clips"]), payload["briefing"]["duration"])
    return payload


def _probe_seconds(path: Path) -> float | None:
    """Return real duration in seconds via ffprobe, or None if unavailable."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(path)],
            check=True, capture_output=True, text=True).stdout.strip()
        return float(out)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


async def _join_clips(urls: list[str], dest: Path, workdir: Path) -> bool:
    """Download and concatenate MP3 clips losslessly via ffmpeg; return False if unavailable."""
    if not urls or not shutil.which("ffmpeg"):
        return False
    parts = workdir / "parts"
    parts.mkdir(parents=True, exist_ok=True)
    names: list[str] = []
    async with httpx.AsyncClient(timeout=300) as client:
        for i, url in enumerate(urls):
            resp = await client.get(url)
            resp.raise_for_status()
            name = f"{i:02d}.mp3"
            (parts / name).write_bytes(resp.content)
            names.append(name)
    listing = workdir / "parts.txt"
    listing.write_text("".join(f"file '{parts / n}'\n" for n in names))
    try:
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0",
                        "-i", str(listing), "-c", "copy", str(dest)],
                       check=True, capture_output=True, text=True)
    except (OSError, subprocess.SubprocessError) as exc:
        log.warning("Could not join the sample audio: %s", exc)
        return False
    return dest.exists() and dest.stat().st_size > 0


async def write_sample_bundle(
    cfg,
    store,
    directory: str = SAMPLE_BUNDLE_DIR,
    *,
    day: str | None = None,
    voice: str | None = None,
    sections: tuple[str, ...] = SHOWCASE_SECTIONS,
    per_section: int = SHOWCASE_PER_SECTION,
) -> dict:
    """Write the checked-in static landing sample MP3 and ``sample.json`` manifest."""
    _, _, payload = _load_showcase_data(cfg, store, day, voice, sections, per_section)
    brief = payload["briefing"]
    clips = brief.pop("clips", [])

    out = Path(directory)
    out.mkdir(parents=True, exist_ok=True)
    audio = out / SAMPLE_BUNDLE_AUDIO
    with tempfile.TemporaryDirectory() as tmp:
        joined = await _join_clips([c["url"] for c in clips], audio, Path(tmp))
    if joined:
        brief["audio_url"] = f"/sample/{SAMPLE_BUNDLE_AUDIO}"
        seconds = _probe_seconds(audio)
        if seconds:
            brief["duration"] = round(seconds, 2)
    else:
        brief["clips"] = clips
        brief["audio_url"] = ""
        audio.unlink(missing_ok=True)

    (out / "sample.json").write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n")
    log.info("Wrote the fixed landing sample to %s (%s, %.1fs)", out,
             brief["audio_url"] or f"{len(clips)} clips", brief["duration"])
    return payload
