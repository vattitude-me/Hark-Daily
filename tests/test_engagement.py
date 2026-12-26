"""Tests for Engagement Waves 1-3 backend helpers, stings, specials, continuity, and polls."""
from __future__ import annotations

import asyncio
import dataclasses
import json
from pathlib import Path

from app import audio, deeper as deeper_mod, podcast, podcast_dialogue, showcase, storypack


def test_generate_studio_stings_produces_valid_mp3s(tmp_path: Path):
    written = audio.generate_studio_stings(tmp_path)
    assert set(written.keys()) == {"open", "section", "close"}
    for name, (path, dur) in written.items():
        assert path.is_file(), name
        raw = path.read_bytes()
        assert len(raw) > 2000, f"{name} too small: {len(raw)}"
        assert raw[:3] == b"ID3" or (raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0), name
        assert 0.4 <= dur <= 2.0, f"{name} duration out of bounds: {dur}"


def test_prior_coverage_matching_requires_two_shared_terms():
    recent = [
        {"date": "2026-12-25", "title": "Bank of Canada holds benchmark interest rate steady"},
        {"date": "2026-12-25", "title": "New telescope captures distant exoplanet atmosphere"},
    ]
    match = podcast_dialogue._find_prior_coverage(
        "Bank of Canada signals shift on interest rate outlook",
        recent,
    )
    assert match is not None
    assert "Bank of Canada" in match["title"]
    assert len(match["shared"]) >= 2

    # Unrelated or identical headlines must not trigger continuity cue
    assert podcast_dialogue._find_prior_coverage("NHL playoffs expand schedule next season", recent) is None
    assert podcast_dialogue._find_prior_coverage(recent[0]["title"], recent) is None


def test_select_story_format_assigns_deep_dive_and_debate_only_with_day():
    # Backward compatibility: day=None never picks deep_dive or pushback_debate
    fmt_legacy, _ = podcast_dialogue.select_story_format("top", 1, sober=False, day=None)
    assert fmt_legacy not in {"deep_dive", "pushback_debate"}

    # With day set: non-sober rank-1 top gets deep_dive
    fmt_top, _ = podcast_dialogue.select_story_format("top", 1, sober=False, day="2026-12-26")
    assert fmt_top == "deep_dive"
    fmt_top_us, _ = podcast_dialogue.select_story_format("top_us", 1, sober=False, day="2026-12-26")
    assert fmt_top_us == "deep_dive"

    # Sober stories remain in sober pool even with day set
    fmt_sober, _ = podcast_dialogue.select_story_format("top", 1, sober=True, day="2026-12-26")
    assert fmt_sober != "deep_dive"
    assert fmt_sober != "pushback_debate"

    # Debate rotates deterministically between markets (even ordinal) and ai (odd ordinal)
    day_a = "2026-12-26"
    day_b = "2026-12-27"
    debates = {
        podcast_dialogue.select_story_format("markets", 1, sober=False, day=day_a)[0],
        podcast_dialogue.select_story_format("ai", 1, sober=False, day=day_a)[0],
        podcast_dialogue.select_story_format("markets", 1, sober=False, day=day_b)[0],
        podcast_dialogue.select_story_format("ai", 1, sober=False, day=day_b)[0],
    }
    assert "pushback_debate" in debates


def test_validate_story_dialogue_and_deeper_bullets_for_deep_dive():
    brief = podcast_dialogue.build_story_brief({
        "id": "dd-1",
        "section": "top",
        "rank": 1,
        "title": "Shopify launches instant checkout for small merchants",
        "summary": "Shopify unveiled a new instant checkout option. Fees stay flat for early merchants. Rival platforms may respond quickly.",
        "article_text": (
            "Shopify unveiled a new instant checkout option. "
            "Fees stay flat for early merchants. "
            "Rival platforms may respond quickly. "
            "Independent boutiques accounted for nearly forty percent of holiday transactions on the network last winter. "
            "Merchants in Ontario and Quebec can enroll without switching payment processors or rewriting storefront templates. "
            "Analyst consensus forecasts broader checkout conversion lifts across mobile shoppers once settlement clears automatically. "
            "Earlier pilot stores reported twenty percent fewer abandoned carts during weekend promotions in Ottawa."
        ),
        "source": "BetaKit",
    })
    assert brief["extra_facts"], "Expected extra_facts beyond F1..F6"
    brief["story_format"] = "deep_dive"
    raw = {
        "deeper": [
            {"label": "Echo", "text": "Shopify says fees stay flat for early merchants who adopt the new instant checkout option."},
            {"label": "Question", "text": "How close did competing platforms come to matching those checkout fees?"},
            {"label": "By the numbers", "text": "Independent boutiques drove forty percent of holiday transactions across the network last winter."},
            {"label": "Background", "text": "Ontario and Quebec merchants enroll without switching payment processors or rewriting storefront templates."},
        ],
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Shopify just launched an instant checkout option built specifically for small merchants across its platform."},
            {"speaker": "b", "purpose": "question", "fact_refs": ["F2"], "text": "Okay, hold on. Are small shops paying more in fees to turn this feature on?"},
            {"speaker": "a", "purpose": "context", "fact_refs": ["F2"], "text": "No, that is the pitch here. Shopify says fees stay flat for early merchants who adopt it."},
            {"speaker": "b", "purpose": "implication", "fact_refs": ["F3"], "text": "Which puts real pressure on rival checkout platforms. They may have to respond with similar terms quickly."},
            {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F1", "F3"], "text": "Right. Faster checkout without higher costs makes Shopify tougher to leave for independent retailers."},
        ],
    }
    turns = podcast_dialogue.validate_story_dialogue(raw, brief, ("Vatzy", "Mina"))
    assert turns is not None and len(turns) == 5
    spoken = podcast_dialogue.spoken_text_of(turns)
    deeper = podcast_dialogue.validate_deeper(raw["deeper"], spoken)
    assert len(deeper) == 2
    assert [d["label"] for d in deeper] == ["By the numbers", "Background"]

    # Fallback returns [] when all facts were already spoken
    spoken_only_brief = {"facts": brief["facts"][:3], "extra_facts": []}
    assert podcast_dialogue.build_fallback_deeper(spoken_only_brief, spoken) == []

    # Fallback uses only unspoken extra_facts when present
    fallback_deeper = podcast_dialogue.build_fallback_deeper(brief, spoken)
    assert 1 <= len(fallback_deeper) <= 3
    assert all("forty percent" in b["text"].lower() or "ontario" in b["text"].lower() or "pilot" in b["text"].lower() or "settlement" in b["text"].lower() for b in fallback_deeper)


def test_backfill_deeper_writes_only_new_bullets_and_skips_empty(cfg, store, monkeypatch):
    day = "2026-12-26"
    voice = "vatzy_reference+mina_reference"
    active_cfg = dataclasses.replace(cfg, story_voice=voice, story_voices=(voice,))
    store.insert("story_audio", {
        "date": day, "section": "top", "rank": 1, "voice": voice,
        "title": "Nova Scotia fort marks 250 years since 1776 siege",
        "url": "https://example.com/nova-scotia", "source": "CBC News",
        "script": "[Vatzy] Revolutionaries laid siege to Fort Cumberland in November 1776. [Mina] How close did they come?",
        "duration": 42.0, "audio_path": f"stories/{day}/top-1.mp3", "deeper": None,
    })
    store.insert("story_audio", {
        "date": day, "section": "tech", "rank": 1, "voice": voice,
        "title": "Unreadable paywalled item",
        "url": "https://example.com/paywalled", "source": "Paywall",
        "script": "[Vatzy] A brief note on a paywalled story.",
        "duration": 20.0, "audio_path": f"stories/{day}/tech-1.mp3", "deeper": None,
    })

    rich_article = (
        "Nova Scotia stayed loyal to Britain during the American Revolution. "
        "Jonathan Eddy led roughly 180 poorly armed fighters across the Chignecto Isthmus. "
        "British warships sailed into the Bay of Fundy with reinforcements from Halifax harbor. "
        "Loyalist refugees later tripled the colonial population across Maritime communities in the 1780s. "
        "Historians at Parks Canada restored earthen ramparts around Fort Cumberland over several decades. "
        "Local museums plan archival exhibits detailing trade links between Boston and Halifax merchants. "
        "British commanders offered land grants to disbanded troops who guarded the overland route."
    )

    async def fake_fetch(urls):
        return {"https://example.com/nova-scotia": rich_article} if "https://example.com/nova-scotia" in urls else {}

    monkeypatch.setattr(deeper_mod, "_ask_writer", lambda _cfg, _stories, _client: {
        "top-1": [
            {"label": "Echo", "text": "Revolutionaries laid siege to Fort Cumberland during November 1776."},
            {"label": "Background", "text": "Jonathan Eddy led roughly 180 fighters while British reinforcements sailed from Halifax harbor."},
            {"label": "By the numbers", "text": "Loyalist refugees tripled the colonial population across Maritime communities during the 1780s."},
        ]
    })

    stats = asyncio.run(deeper_mod.backfill_deeper(active_cfg, store, day=day, fetch_articles=fake_fetch))
    assert stats["written"] == 1
    assert stats["empty"] == 1
    assert stats["no_article"] == 1
    ns_row = next(r for r in store.tables["story_audio"] if r["section"] == "top")
    assert [b["label"] for b in ns_row["deeper"]] == ["Background", "By the numbers"]


def test_day_closer_kind_and_plan_pieces_with_specials():
    assert podcast.day_closer_kind("2026-12-21")[0] == "watch_week"      # Monday
    assert podcast.day_closer_kind("2026-12-22")[0] == "quick_take"      # Tuesday
    assert podcast.day_closer_kind("2026-12-23")[0] == "stat_of_day"     # Wednesday
    assert podcast.day_closer_kind("2026-12-24")[0] == "quick_take"      # Thursday
    assert podcast.day_closer_kind("2026-12-25")[0] == "wildcard"        # Friday
    assert podcast.day_closer_kind("2026-12-26")[0] == "weekend_rewind"  # Saturday
    assert podcast.day_closer_kind("2026-12-27")[0] == "weekend_rewind"  # Sunday

    scripts = [
        {"section": "top", "rank": 1, "title": "Canada lead", "summary": "Canada summary."},
        {"section": "top_us", "rank": 1, "title": "US lead", "summary": "US summary."},
        {"section": "top_in", "rank": 1, "title": "India lead", "summary": "India summary."},
    ]
    # Default: no specials added
    plain_keys = {p.key for p in podcast.plan_pieces(scripts)}
    assert "pod_closer_special" not in plain_keys
    assert "pod_weekend_rewind_ca" not in plain_keys

    # Weekday with specials: closer special only
    weekday_keys = {p.key for p in podcast.plan_pieces(scripts, include_specials=True, day="2026-12-23")}
    assert "pod_closer_special" in weekday_keys
    assert "pod_weekend_rewind_ca" not in weekday_keys

    # Weekend with specials: closer special + per-edition rewind
    weekend_keys = {p.key for p in podcast.plan_pieces(scripts, include_specials=True, day="2026-12-26")}
    assert "pod_closer_special" in weekend_keys
    assert {"pod_weekend_rewind_ca", "pod_weekend_rewind_us", "pod_weekend_rewind_in"} <= weekend_keys


def test_write_pieces_with_extras_passes_poll_continuity_and_builds_fallbacks(cfg, monkeypatch):
    scripts = [
        {"section": "top", "rank": 1, "title": "Bank of Canada holds key rate", "summary": "Rate held steady."},
        {"section": "top_us", "rank": 1, "title": "US grid expansion passes Senate", "summary": "Energy bill moves."},
        {"section": "top_in", "rank": 1, "title": "ISRO sets lunar mission date", "summary": "Launch planned."},
    ]
    pieces = podcast.plan_pieces(scripts, include_specials=True, day="2026-12-26")
    captured_payloads: list[dict] = []

    def fake_chat(client, **kwargs):
        user_msg = kwargs["messages"][1]["content"]
        captured_payloads.append(json.loads(user_msg))
        return json.dumps({
            "daily_polls": {
                "ca": {
                    "question": "Should the Bank of Canada cut rates next?",
                    "options": ["Cut now", "Hold steady", "Too soon"],
                    "story_section": "top",
                    "story_rank": 1,
                }
            },
            "push_teasers": {
                "ca": "Ottawa holds steady, a major energy shift, and one lunar surprise ready now.",
            },
        })

    monkeypatch.setattr(podcast.llm, "ai_provider_chain", lambda _cfg, bin_lookup=None: [("m", "http://x", "k", "p")])
    monkeypatch.setattr(podcast.llm, "generate_chat_text", fake_chat)

    written, extras, _ = podcast.write_pieces_with_extras(
        cfg, pieces, ("Vatzy", "Mina"), "2026-12-26", scripts,
        yesterdays_poll_results={"ca": "64 percent voted Hold steady"},
    )
    assert "pod_closer_special" in written
    assert "pod_weekend_rewind_ca" in written
    assert captured_payloads and captured_payloads[0]["yesterdays_poll_result"]["ca"] == "64 percent voted Hold steady"
    assert extras["daily_polls"]["ca"]["question"].startswith("Should the Bank of Canada")
    assert len(extras["daily_polls"]["us"]["options"]) == 3  # fallback filled in
    assert "Ottawa holds steady" in extras["push_teasers"]["ca"]
    assert extras["push_teasers"]["in"]  # fallback filled in


def test_upsert_story_audio_batch_strips_missing_optional_columns(store, monkeypatch):
    calls: list[list[dict]] = []
    orig_insert = store.insert

    def fake_insert(table, values, on_conflict=None):
        calls.append(values)
        if values and "deeper" in values[0]:
            raise RuntimeError('column "deeper" of relation "story_audio" does not exist')
        if values and "story_format" in values[0]:
            raise RuntimeError('column "story_format" of relation "story_audio" does not exist')
        return orig_insert(table, values, on_conflict=on_conflict)

    monkeypatch.setattr(store, "insert", fake_insert)
    rows = [{
        "date": "2026-12-26", "section": "top", "rank": 1, "voice": "vatzy_reference+mina_reference",
        "title": "Test", "url": "https://example.com/1", "source": "Src", "script": "Script",
        "duration": 20.0, "audio_path": "stories/2026-12-26/top-1.mp3",
        "deeper": [{"label": "Why it matters", "text": "Key point for listeners."}],
        "story_format": "deep_dive",
    }]
    storypack.upsert_story_audio_batch(store, rows)
    assert len(calls) == 3
    assert len(store.tables["story_audio"]) == 1
    assert "deeper" not in store.tables["story_audio"][0]
    assert "story_format" not in store.tables["story_audio"][0]


def test_publish_showcase_includes_poll_teaser_deeper_and_filters_rewind(cfg, store):
    day = "2026-12-26"
    active_cfg = dataclasses.replace(
        cfg,
        story_voice="vatzy_reference+mina_reference",
        story_voices=("vatzy_reference+mina_reference",),
        podcast_hosts=("vatzy_reference", "mina_reference"),
    )
    for sec in ("top", "top_us", "top_in"):
        store.insert("story_audio", {
            "date": day, "section": sec, "rank": 1, "voice": "vatzy_reference+mina_reference",
            "title": f"Story {sec}", "url": f"https://example.com/{sec}", "source": "Src",
            "script": "Script", "duration": 25.0, "audio_path": f"stories/{day}/{sec}-1.mp3",
        })
    for key in ("podcast_ready", "pod_open_1", "pod_closer_special", "pod_weekend_rewind_ca", "pod_weekend_rewind_us", "pod_close_1"):
        store.insert("podcast_clips", {
            "date": day, "hosts": "vatzy_reference+mina_reference", "clip_key": key,
            "text": key, "duration": 6.0, "audio_path": f"podcast/{day}/{key}.mp3", "writer": "test",
        })
    engagement_meta = {
        "daily_polls": {"ca": {"question": "Canada poll?", "options": ["A", "B", "C"], "story_section": "top", "story_rank": 1}},
        "push_teasers": {"ca": "Canada curiosity hook."},
    }
    rows_meta = {
        ("top", 1, "vatzy_reference+mina_reference"): {
            "deeper": [{"label": "Why it matters", "text": "Merged into CDN manifest."}],
            "story_format": "deep_dive",
        }
    }
    asyncio.run(showcase.publish_showcase(
        active_cfg, store, day=day, voice="vatzy_reference+mina_reference",
        engagement_meta=engagement_meta, rows_meta=rows_meta,
    ))
    ca_data = json.loads(store.objects["showcase/pack-ca.json"])
    us_data = json.loads(store.objects["showcase/pack-us.json"])
    assert ca_data["daily_poll"]["question"] == "Canada poll?"
    assert ca_data["push_teaser"] == "Canada curiosity hook."
    assert ca_data["story_audio"][0]["story_format"] == "deep_dive"
    assert ca_data["story_audio"][0]["deeper"][0]["label"] == "Why it matters"

    ca_pod = {c["clip_key"] for c in ca_data["podcast_clips"]}
    us_pod = {c["clip_key"] for c in us_data["podcast_clips"]}
    assert "pod_closer_special" in ca_pod and "pod_closer_special" in us_pod
    assert "pod_weekend_rewind_ca" in ca_pod and "pod_weekend_rewind_us" not in ca_pod
    assert "pod_weekend_rewind_us" in us_pod and "pod_weekend_rewind_ca" not in us_pod
