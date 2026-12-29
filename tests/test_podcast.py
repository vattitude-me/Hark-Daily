from __future__ import annotations

import asyncio
import dataclasses
import json

import httpx
import pytest

from app import podcast, storypack
from tests.conftest import FakeStore

run = asyncio.run
HOSTS = ("Matthew", "Kelly")
SCRIPTS = [
    {"section": "top", "rank": 1, "title": "Floods hit the east coast", "summary": "Heavy rain caused floods."},
    {"section": "top", "rank": 2, "title": "Second top story", "summary": "x"},
    {"section": "ai", "rank": 1, "title": "New AI model launches", "summary": "A lab released a model."},
]


def _cfg(cfg, **kw):
    kw.setdefault("podcast_include_teasers", True)
    return dataclasses.replace(cfg, podcast_enabled=True,
                               podcast_hosts=("matthew_reference", "kelly_reference"), **kw)


def _ai_json(**over):
    good = lambda *t: [{"speaker": s, "text": x} for s, x in t]  # noqa: E731
    data = {
        "open": [good(("a", "Good morning Kelly, how are you?"), ("b", "Great, Matthew!"))] * 3,
        "close": [good(("a", "That's all. Bye."))] * 2,
        "tease": {"top": good(("a", "Scary floods today."), ("b", "Yes.")),
                  "ai": good(("a", "Exciting AI news."))},
        "bridge": {"top": good(("a", "Starting with the main story.")), "ai": good(("b", "Now AI."))},
    }
    data.update(over)
    return data


def _client(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


def _ok(data):
    return lambda req: httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(data)}}]})


# ------------------------------------------------------------------ catalogue
def test_plan_has_variants_and_a_tease_per_present_section():
    keys = [p.key for p in podcast.plan_pieces(SCRIPTS, include_teasers=True)]
    assert keys.count("pod_open_1") == 1 and "pod_open_3" in keys and "pod_close_2" in keys
    assert "pod_open_ca_1" in keys
    assert "pod_tease_top" in keys and "pod_tease_ai" in keys and "pod_tease_sports" not in keys
    tease = next(p for p in podcast.plan_pieces(SCRIPTS, include_teasers=True) if p.key == "pod_tease_top")
    assert tease.headline == "Floods hit the east coast"  # rank 1, not rank 2

    # When US and India top stories are present, their regional openers are planned
    scripts_with_all = SCRIPTS + [
        {"section": "top_us", "rank": 1, "title": "US Headline", "summary": "US Summary"},
        {"section": "top_in", "rank": 1, "title": "India Headline", "summary": "India Summary"},
    ]
    all_keys = [p.key for p in podcast.plan_pieces(scripts_with_all, include_teasers=True)]
    assert "pod_open_us_1" in all_keys and "pod_open_in_1" in all_keys


def test_plan_default_omits_teasers_and_ask_ai_populates_sections(cfg):
    pieces = podcast.plan_pieces(SCRIPTS)
    keys = [p.key for p in pieces]
    assert not any(k.startswith("pod_tease_") for k in keys)
    assert "pod_bridge_top" in keys and "pod_bridge_ai" in keys

    seen_payloads = []

    def handler(req):
        body = json.loads(req.content)
        seen_payloads.append(json.loads(body["messages"][1]["content"]))
        return _ok(_ai_json())(req)

    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("m1",))
    written, problems = podcast.ask_ai(c, pieces, HOSTS, "2026-10-27", client=_client(handler))
    assert problems == []
    assert set(seen_payloads[0]["sections"].keys()) == {"top", "ai"}
    assert seen_payloads[0]["sections"]["top"]["headline"] == "Floods hit the east coast"
    assert "pod_bridge_top" in written and "pod_open_1" in written


# ------------------------------------------------------------------ validation
@pytest.mark.parametrize("raw", [
    None, [], "text", [{"speaker": "c", "text": "hi"}], [{"speaker": "a", "text": ""}],
    [{"speaker": "a", "text": "see https://x.com"}], [{"speaker": "a", "text": "*bold*"}],
    [{"speaker": "a", "text": "word " * 60}], [{"speaker": "a", "text": "hi"}] * 9, ["not a dict"],
])
def test_validate_rejects_bad_pieces(raw):
    assert podcast.validate_turns(raw, "open") is None


def test_validate_accepts_good_piece():
    assert podcast.validate_turns([{"speaker": "A", "text": "Hi there"}, {"speaker": "b", "text": "Hey"}], "open") \
        == [(0, "Hi there"), (1, "Hey")]


def test_validate_rejects_alien_bridge_categories():
    # Science bridge mentioning sports or politics must be rejected
    bad_science = [{"speaker": "a", "text": "And in sports."}]
    assert podcast.validate_turns(bad_science, "bridge", section="science") is None

    # Sports bridge mentioning science or top headlines must be rejected
    bad_sports = [{"speaker": "b", "text": "Now for the top headlines."}]
    assert podcast.validate_turns(bad_sports, "bridge", section="sports") is None

    # Legitimate science bridge is accepted
    good_science = [{"speaker": "a", "text": "In the world of science and discovery."}]
    assert podcast.validate_turns(good_science, "bridge", section="science") is not None


def test_clean_slop_purges_ai_cliches():
    assert podcast.clean_slop("Alright Kelly, let's roll!") == "Alright Kelly, let's get started!"
    assert podcast.clean_slop("It has been a whirlwind today.") == "It has been a lot happening today."
    assert podcast.clean_slop("Let's dive into the details.") == "Let's look at the details."
    assert podcast.clean_slop("There is quite a lot to unpack here.") == "There is a lot of details here here." or \
           "unpack" not in podcast.clean_slop("There is quite a lot to unpack here.")
    assert "buckle up" not in podcast.clean_slop("Buckle up everyone, big news.")


# ------------------------------------------------------------------ templates
def test_templates_cover_every_piece_without_ai(cfg):
    pieces = podcast.plan_pieces(SCRIPTS, include_teasers=True)
    written, problems = podcast.write_pieces(cfg, pieces, HOSTS, "2026-10-27")
    assert problems == ["no AI key configured"]
    assert set(written) == {p.key for p in pieces}
    for p in pieces:
        w = written[p.key]
        assert w.writer == "built-in"
        assert podcast.validate_turns([{"speaker": "ab"[s], "text": t} for s, t in w.turns], p.kind) is not None, p.key
        assert "{" not in podcast.transcript(w.turns)
    assert "Kelly" in podcast.transcript(written["pod_open_1"].turns)
    assert "Floods hit the east coast" in podcast.transcript(written["pod_tease_top"].turns) \
        or "Floods" in podcast.transcript(written["pod_tease_top"].turns)


# ------------------------------------------------------------------ AI chain
def test_ai_pieces_used_and_bad_ones_replaced(cfg):
    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("m1",))
    data = _ai_json(bridge={"top": [{"speaker": "a", "text": "http://spam"}], "ai": [{"speaker": "b", "text": "Now AI."}]})
    written, problems = podcast.write_pieces(c, podcast.plan_pieces(SCRIPTS, include_teasers=True), HOSTS, "2026-10-27", client=_client(_ok(data)))
    assert written["pod_open_1"].writer == "m1"
    assert written["pod_tease_ai"].writer == "m1"
    assert written["pod_bridge_ai"].writer == "m1"
    assert written["pod_bridge_top"].writer == "built-in"  # invalid -> template
    assert problems == []


def test_falls_through_models_then_template(cfg):
    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("bad", "good"))

    def handler(req):
        if json.loads(req.content)["model"] == "bad":
            return httpx.Response(429, text="rate limited")
        return _ok(_ai_json())(req)

    written, problems = podcast.write_pieces(c, podcast.plan_pieces(SCRIPTS), HOSTS, "2026-10-27", client=_client(handler))
    assert written["pod_open_1"].writer == "good"
    assert len(problems) == 1 and "bad" in problems[0]


def test_ai_down_everywhere_uses_templates(cfg):
    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("m",))
    written, problems = podcast.write_pieces(
        c, podcast.plan_pieces(SCRIPTS), HOSTS, "2026-10-27",
        client=_client(lambda r: httpx.Response(500, text="boom")))
    assert {w.writer for w in written.values()} == {"built-in"} and problems


def test_garbage_json_uses_templates(cfg):
    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("m",))
    h = lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "not json"}}]})  # noqa: E731
    written, problems = podcast.write_pieces(c, podcast.plan_pieces(SCRIPTS), HOSTS, "2026-10-27", client=_client(h))
    assert {w.writer for w in written.values()} == {"built-in"} and problems


# ------------------------------------------------------------------ audio
@pytest.fixture
def voice(monkeypatch):
    calls = []

    async def fake_synth(client, base, text, voice, attempts=3, *args, **kwargs):
        calls.append((voice, text))
        if "FAIL" in text:
            raise RuntimeError("tts refused")
        return f"<{voice}>".encode(), 2.0

    monkeypatch.setattr(storypack, "synthesise", fake_synth)
    return calls


def test_flag_off_does_nothing(cfg, voice):
    store = FakeStore()
    assert run(podcast.build_podcast(dataclasses.replace(cfg, podcast_enabled=False), store, SCRIPTS,
                                     day="2026-10-27", base="http://v")) == []
    assert not voice and not store.tables


def test_publishes_pieces_and_ready_marker(cfg, voice):
    store = FakeStore()
    rows = run(podcast.build_podcast(_cfg(cfg), store, SCRIPTS, day="2026-10-27", base="http://v"))
    keys = {r["clip_key"] for r in store.tables["podcast_clips"]}
    assert podcast.READY_KEY in keys and "pod_open_1" in keys and "pod_tease_ai" in keys and "pod_closer_special" in keys
    assert len(rows) == len(podcast.plan_pieces(SCRIPTS, include_teasers=True, include_specials=True, day="2026-10-27"))
    # Both hosts speak, each with their own voice, and the audio is stored.
    assert {v for v, _ in voice} == {"matthew_reference", "kelly_reference"}
    assert all(r["audio_path"] in store.objects for r in rows)
    assert all(r["duration"] > 0 for r in rows)


def test_rerun_reuses_existing_pieces(cfg, voice):
    store = FakeStore()
    run(podcast.build_podcast(_cfg(cfg), store, SCRIPTS, day="2026-10-27", base="http://v"))
    first = len(voice)
    run(podcast.build_podcast(_cfg(cfg), store, SCRIPTS, day="2026-10-27", base="http://v"))
    assert len(voice) == first


def test_one_failed_piece_is_skipped_but_podcast_still_ready(cfg, voice, monkeypatch):
    store = FakeStore()
    monkeypatch.setitem(podcast.BRIDGE_TEMPLATES, "excited", [(1, "FAIL now")])
    with pytest.raises(podcast.PodcastIncomplete) as err:
        run(podcast.build_podcast(_cfg(cfg), store, SCRIPTS, day="2026-10-27", base="http://v"))
    assert "pod_bridge_ai" in str(err.value)
    keys = {r["clip_key"] for r in store.tables["podcast_clips"]}
    assert podcast.READY_KEY in keys and "pod_bridge_ai" not in keys and "pod_tease_ai" in keys


def test_no_opening_means_not_ready(cfg, voice, monkeypatch):
    store = FakeStore()
    monkeypatch.setattr(podcast, "OPEN_TEMPLATES", [[(0, "FAIL")]])
    monkeypatch.setattr(podcast, "OPEN_TEMPLATES_CA", [[(0, "FAIL")]])
    monkeypatch.setattr(podcast, "OPEN_TEMPLATES_US", [[(0, "FAIL")]])
    monkeypatch.setattr(podcast, "OPEN_TEMPLATES_IN", [[(0, "FAIL")]])
    with pytest.raises(podcast.PodcastIncomplete):
        run(podcast.build_podcast(_cfg(cfg), store, SCRIPTS, day="2026-10-27", base="http://v"))
    assert podcast.READY_KEY not in {r["clip_key"] for r in store.tables.get("podcast_clips", [])}


def test_bad_host_config_is_reported_not_crashing(cfg, voice):
    c = dataclasses.replace(cfg, podcast_enabled=True, podcast_hosts=("only_one",))
    with pytest.raises(podcast.PodcastIncomplete):
        run(podcast.build_podcast(c, FakeStore(), SCRIPTS, day="2026-10-27", base="http://v"))


# ------------------------------------------------------------------ voice tags
def _t(text, who="a"):
    return [{"speaker": who, "text": text}]


def test_known_voice_tags_are_kept_and_unknown_brackets_rejected():
    assert podcast.validate_turns(_t("[Chuckle] Fair point."), "tease", "ai") == [(0, "[chuckle] Fair point.")]
    assert podcast.validate_turns(_t("[shout] Fair point."), "tease", "ai") is None
    assert podcast.validate_turns(_t("[[pause:2]] hi"), "open") is None


def test_too_many_tags_rejected_and_tags_dont_count_as_words():
    assert podcast.validate_turns(_t("[laugh] a [sigh] b [gasp] c"), "open") is None
    just_fits = " ".join(["word"] * podcast.MAX_WORDS["bridge"])
    assert podcast.validate_turns(_t(f"[chuckle] {just_fits}"), "bridge", "ai") is not None


def test_tags_removed_in_sober_sections():
    assert podcast.validate_turns(_t("[laugh] Big floods today."), "tease", "top") == [(0, "Big floods today.")]
    assert podcast.validate_turns(_t("[sigh] Tough vote."), "bridge", "politics") == [(0, "Tough vote.")]
    assert podcast.validate_turns(_t("[laugh] Good morning!"), "open") == [(0, "[laugh] Good morning!")]


def test_captions_have_no_tags_but_voice_gets_them(cfg, voice):
    store = FakeStore()
    run(podcast.build_podcast(_cfg(cfg), store, SCRIPTS, day="2026-10-27", base="http://v"))
    assert any("[" in line for _, line in voice)
    assert all("[" not in r["text"] for r in store.tables["podcast_clips"])


def test_clean_replaces_emdashes_and_endashes():
    assert podcast._clean("News today — AI is booming – and fast") == "News today, AI is booming, and fast"
    assert podcast._clean("Ready —. Yes.") == "Ready. Yes."
    turns = podcast.validate_turns([{"speaker": "a", "text": "Hello — how are you?"}], "open")
    assert turns == [(0, "Hello, how are you?")]


def test_validate_turns_enforces_and_auto_repairs_host_identity():
    hosts = ("Matthew", "Kelly")
    # Swapped names: speaker 'a' (Matthew) says "And I am Kelly", speaker 'b' (Kelly) says "I am Matthew"
    swapped = [
        {"speaker": "a", "text": "Record oil profits in Alberta."},
        {"speaker": "b", "text": "It is Tuesday, and we are unpacking that. I am Matthew."},
        {"speaker": "a", "text": "And I am Kelly. You are listening to Hark Daily."},
    ]
    turns = podcast.validate_turns(swapped, "open", hosts=hosts)
    assert turns is not None
    assert turns[1] == (1, "It is Tuesday, and we are unpacking that. I am Kelly.")
    assert turns[2] == (0, "And I am Matthew. You are listening to Hark Daily.")

    # Legitimate cross-referencing of co-host:
    valid_cross = [
        {"speaker": "a", "text": "From Hark Daily, I'm Matthew alongside Kelly."},
        {"speaker": "b", "text": "Great to be here with you, Matthew."},
    ]
    turns_valid = podcast.validate_turns(valid_cross, "open", hosts=hosts)
    assert turns_valid is not None
    assert turns_valid[0] == (0, "From Hark Daily, I'm Matthew alongside Kelly.")
    assert turns_valid[1] == (1, "Great to be here with you, Matthew.")

    # Blatant unrepairable contradiction: speaker 'a' says "This is Kelly"
    contradiction = [
        {"speaker": "a", "text": "This is Kelly here on the show."},
    ]
    assert podcast.validate_turns(contradiction, "open", hosts=hosts) is None


# ------------------------------------------------------------------ story dialogue & PCM stitching
SAMPLE_STORY = {
    "id": "s-ai-1",
    "section": "ai",
    "rank": 1,
    "title": "Open weights model matches frontier reasoning benchmarks",
    "source": "TechCrunch",
    "url": "https://techcrunch.com/2026/10/30/open-weights-model",
    "summary": "Researchers released a 32-billion-parameter model that runs on consumer workstations.",
    "article_text": (
        "Researchers released a 32-billion-parameter model that runs on consumer workstations. "
        "The release includes full training recipes and an Apache 2.0 license for commercial teams. "
        "Independent benchmarks show it matching much larger proprietary systems on coding tasks."
    ),
    "script": "Open weights model matches frontier reasoning benchmarks.",
}


def test_provider_chain_prioritizes_groq_before_gemini(cfg, monkeypatch):
    c = dataclasses.replace(
        cfg,
        agy_enabled=False,
        groq_api_key="g_key",
        groq_models=("groq-m1",),
        local_llm_url="http://localhost:11434/v1/chat/completions",
        local_llm_model="llama3.1:8b",
        gemini_api_key="gem_key",
        gemini_models=("gemini-3.5-flash-lite",),
    )
    chain = podcast._ai_provider_chain(c)
    assert [provider for _, _, _, provider in chain] == ["Groq", "LocalLLM", "Gemini"]

    monkeypatch.setattr(podcast, "_agy_bin", lambda: "/opt/homebrew/bin/agy")
    c_with_agy = dataclasses.replace(c, agy_enabled=True, agy_model="gemini-4-hydrogen-low")
    chain_agy = podcast._ai_provider_chain(c_with_agy)
    assert [provider for _, _, _, provider in chain_agy] == ["AntigravityCLI", "Groq", "LocalLLM", "Gemini"]


def test_build_story_brief_extracts_facts_and_sober_flag():
    brief = podcast.build_story_brief(SAMPLE_STORY)
    assert brief["section"] == "ai"
    assert brief["sober"] is False
    assert len(brief["facts"]) >= 3
    assert brief["facts"][0]["id"] == "F1"

    sober_brief = podcast.build_story_brief({**SAMPLE_STORY, "section": "politics_us"})
    assert sober_brief["sober"] is True


def test_validate_story_dialogue_enforces_alternation_and_sober_tags():
    brief = podcast.build_story_brief(SAMPLE_STORY)
    good_raw = {
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "A new 32 billion parameter open model just landed with frontier coding scores."},
            {"speaker": "b", "purpose": "question", "fact_refs": ["F2"], "text": "And it actually runs on a single workstation [chuckle] under an Apache license?"},
            {"speaker": "a", "purpose": "context", "fact_refs": ["F2", "F3"], "text": "Yes, the team published the full training recipe alongside the weights."},
            {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F3"], "text": "That gives smaller developer teams a serious local alternative, according to TechCrunch."},
        ]
    }
    turns = podcast.validate_story_dialogue(good_raw, brief)
    assert turns is not None and len(turns) == 4
    assert [t.speaker for t in turns] == [0, 1, 0, 1]
    assert "[chuckle]" in turns[1].text
    assert turns[1].pause_after == podcast.PURPOSE_PAUSES["question"]

    # Canned reflex tag at start of Turn 2 is stripped automatically
    leading_raw = {
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "A new 32 billion parameter open model just landed with frontier coding scores."},
            {"speaker": "b", "purpose": "question", "fact_refs": ["F2"], "text": "[laugh] And it actually runs on a single workstation under an Apache license?"},
            {"speaker": "a", "purpose": "context", "fact_refs": ["F2", "F3"], "text": "Yes, the team published the full training recipe alongside the weights."},
            {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F3"], "text": "That gives smaller developer teams a serious local alternative, according to TechCrunch."},
        ]
    }
    cleaned_turns = podcast.validate_story_dialogue(leading_raw, brief)
    assert cleaned_turns is not None
    assert not cleaned_turns[1].text.startswith("[laugh]")
    assert cleaned_turns[1].text.startswith("And it actually runs")

    # Sober section strips paralinguistic tags
    sober_brief = podcast.build_story_brief({**SAMPLE_STORY, "section": "top"})
    sober_turns = podcast.validate_story_dialogue(good_raw, sober_brief)
    assert sober_turns is not None
    assert "[chuckle]" not in sober_turns[1].text

    # Single-speaker monologue is rejected
    monologue = {"turns": [{**t, "speaker": "a"} for t in good_raw["turns"]]}
    assert podcast.validate_story_dialogue(monologue, brief) is None

    # Swearing / profanity is strictly rejected
    profane_raw = {
        "turns": [
            {"speaker": "b", "text": "Did you hear about Soul Glo's latest record?"},
            {"speaker": "a", "text": "Who the fuck gon beat my ass?"},
            {"speaker": "b", "text": "It is hailed as a punk milestone."},
        ]
    }
    assert podcast.validate_story_dialogue(profane_raw, brief) is None


def test_generate_story_dialogue_uses_groq_and_repairs_invalid_first_attempt(cfg):
    c = dataclasses.replace(cfg, groq_api_key="g_key", groq_models=("groq-fast",))
    attempts = 0

    def handler(req):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            # First attempt returns only 1 turn (invalid)
            bad = {"summary": "Short.", "turns": [{"speaker": "a", "text": "Too short."}]}
            return _ok(bad)(req)
        good = {
            "summary": "A 32B open model runs on workstations with Apache 2.0 licensing.",
            "turns": [
                {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Researchers just released a 32 billion parameter model built for workstations."},
                {"speaker": "b", "purpose": "context", "fact_refs": ["F2"], "text": "It ships with full training recipes and an Apache 2.0 commercial license."},
                {"speaker": "a", "purpose": "implication", "fact_refs": ["F3"], "text": "Independent benchmarks put it right alongside much larger proprietary systems on coding."},
                {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2", "F3"], "text": "That is a major step forward for local developer workflows, TechCrunch reports."},
            ],
        }
        return _ok(good)(req)

    dialogue = podcast.generate_story_dialogue(c, SAMPLE_STORY, HOSTS, client=_client(handler), force=True)
    assert attempts == 2
    assert dialogue.writer == "groq-fast"
    assert len(dialogue.turns) == 4
    formatted = podcast.format_dialogue_transcript(dialogue.turns, HOSTS)
    assert "[Matthew]" in formatted and "[Kelly]" in formatted


def test_generate_story_dialogue_falls_back_to_grounded_facts_when_ai_offline(cfg):
    dialogue = podcast.generate_story_dialogue(cfg, SAMPLE_STORY, HOSTS, force=True)
    assert dialogue.writer == "built-in"
    assert len(dialogue.turns) >= 3
    assert {t.speaker for t in dialogue.turns} == {0, 1}


def test_stitch_turns_inserts_audible_silence_between_hosts():
    from app import audio
    sr = 24000
    t = audio. np.arange(int(0.5 * sr), dtype=audio.np.float32) / sr
    tone = 0.2 * audio.np.sin(2 * audio.np.pi * 220 * t)
    pause_sec = 0.40
    combined, marks = audio.stitch_turns([(tone, pause_sec), (tone, 0.35)], sr=sr)
    assert len(marks) == 2
    gap_start = int(marks[0][1] * sr) + int(0.05 * sr)
    gap_end = int(marks[1][0] * sr) - int(0.05 * sr)
    assert gap_end > gap_start
    gap_rms = float(audio.np.sqrt(audio.np.mean(combined[gap_start:gap_end] ** 2)))
    assert gap_rms < 1e-4, f"Expected near-zero silence between turns, got RMS={gap_rms}"


def test_voice_scripts_duo_synthesizes_two_host_conversation(cfg, voice):
    store = FakeStore()
    c = _cfg(cfg)
    rows = run(storypack.voice_scripts(
        store, [SAMPLE_STORY], day="2026-10-30", voice="matthew_reference+kelly_reference",
        base="http://v", force=True, cfg=c,
    ))
    assert len(rows) == 1
    row = rows[0]
    assert row["voice"] == "matthew_reference+kelly_reference"
    assert "[Matthew]" in row["script"] and "[Kelly]" in row["script"]
    assert {v for v, _ in voice} == {"matthew_reference", "kelly_reference"}
    assert row["audio_path"] in store.objects
    assert row["duration"] > 1.0


def test_voice_normalize_converts_financial_and_textual_shorthand():
    from app.tts.text import voice_normalize
    assert voice_normalize("Anthropic raised $5B at a $60B valuation.") == "Anthropic raised 5 billion dollars at a 60 billion dollars valuation."
    assert voice_normalize("Revenue jumped 15% in Q3 vs Q2 w/ $500K in profit.") == "Revenue jumped 15 percent in the third quarter versus the second quarter with 500 thousand dollars in profit."
    assert voice_normalize("Acquisition cost €50M and £10B before the IPO.") == "Acquisition cost 50 million euros and 10 billion pounds before the I P O."
    assert voice_normalize("[chuckle] The stock gained $25.") == "[chuckle] The stock gained 25 dollars."


def test_voice_phonetic_normalize_fixes_proper_noun_pronunciation():
    from app.tts.text import voice_phonetic_normalize
    assert voice_phonetic_normalize("Carney's 2nd budget earmarks billions.") == "Car-nee's 2nd budget earmarks billions."
    assert voice_phonetic_normalize("Prime Minister Mark Carney announced funding.") == "Prime Minister Mark Car-nee announced funding."
    assert voice_phonetic_normalize("Pierre Poilievre criticized the budget.") == "Pierre Pwal-ee-ev criticized the budget."
    assert voice_phonetic_normalize("Justin Trudeau and Chrystia Freeland spoke.") == "Justin Troo-doh and Kris-tya Freeland spoke."
    assert voice_phonetic_normalize("Visiting Calgary and Saskatchewan next week.") == "Visiting Cal-gree and Suh-skatch-uh-wun next week."


def test_prompt_demands_voice_based_spoken_text():
    assert "VOICE-BASED TEXT" in podcast.STORY_DIALOGUE_PROMPT
    assert "$5B" in podcast.STORY_DIALOGUE_PROMPT
    assert "5 billion dollars" in podcast.STORY_DIALOGUE_PROMPT
    assert "VOICE-BASED SPOKEN TEXT" in podcast.SYSTEM_PROMPT


def test_format_dialogue_transcript_normalizes_textual_shorthand():
    turns = [
        podcast.DialogueTurn(speaker=0, text="They secured $5B in funding.", purpose="lead", fact_refs=["F1"]),
        podcast.DialogueTurn(speaker=1, text="That represents 15% growth in Q3.", purpose="context", fact_refs=["F2"]),
    ]
    script = podcast.format_dialogue_transcript(turns, HOSTS)
    assert "[Matthew] They secured 5 billion dollars in funding." in script
    assert "[Kelly] That represents 15 percent growth in the third quarter." in script


def test_validate_story_dialogue_allows_short_human_reactions_and_quick_hits():
    brief = podcast.build_story_brief(SAMPLE_STORY)
    # Format 1: Explainer + 1-word human reaction ("Huh.") + continuation
    explainer_raw = {
        "turns": [
            {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "A research lab just dropped a 32 billion parameter open model that actually runs on a standard workstation."},
            {"speaker": "a", "purpose": "reaction", "fact_refs": ["F1"], "text": "Huh."},
            {"speaker": "b", "purpose": "context", "fact_refs": ["F2", "F3"], "text": "And they included the full training recipe under an Apache 2.0 license, matching much bigger proprietary models on coding."},
            {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F3"], "text": "That is a real shift for smaller teams who want to run everything locally."},
        ]
    }
    turns = podcast.validate_story_dialogue(explainer_raw, brief)
    assert turns is not None and len(turns) == 4
    assert turns[1].text == "Huh."
    assert turns[1].pause_after == 0.28

    # Format 4: Quick hit (2 turns total)
    quick_hit_raw = {
        "turns": [
            {"speaker": "b", "purpose": "lead", "fact_refs": ["F1", "F2"], "text": "Researchers just released a 32 billion parameter open model with full training recipes under an Apache license."},
            {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F3"], "text": "And independent benchmarks show it matching much larger proprietary systems on coding while running on a single workstation."},
        ]
    }
    qh_turns = podcast.validate_story_dialogue(quick_hit_raw, brief)
    assert qh_turns is not None and len(qh_turns) == 2


def test_select_story_format_rotates_and_never_repeats_consecutive():
    prev = None
    chosen_formats = []
    for rank in range(1, 7):
        fmt, desc = podcast.select_story_format("ai", rank, sober=False, previous_format=prev)
        assert fmt in podcast.STORY_FORMATS
        assert desc
        if prev is not None:
            assert fmt != prev, f"Rank {rank} repeated previous format {prev}"
        chosen_formats.append(fmt)
        prev = fmt
    assert len(set(chosen_formats)) == 6


def test_select_story_lead_assigns_matthew_to_heavy_and_kelly_to_light():
    heavy_brief = podcast.build_story_brief({**SAMPLE_STORY, "id": "pol-1", "section": "politics"})
    markets_brief = podcast.build_story_brief({**SAMPLE_STORY, "id": "mkt-1", "section": "markets"})
    light_brief = podcast.build_story_brief({**SAMPLE_STORY, "id": "ent-2", "section": "entertainment"})
    assert "Matthew ('a'" in podcast.select_story_lead(heavy_brief, HOSTS) or "Kelly ('b') opens this one in a rare serious role reversal" in podcast.select_story_lead(heavy_brief, HOSTS)
    assert "Matthew" in podcast.select_story_lead(markets_brief, HOSTS)
    assert "Kelly" in podcast.select_story_lead(light_brief, HOSTS)


def test_parse_story_dialogue_payload_supports_script_lines_and_json():
    brief = podcast.build_story_brief(SAMPLE_STORY)
    script_lines = (
        "KELLY: A new 32 billion parameter open model just landed that runs on a single workstation.\n"
        "MATTHEW: Wait, really?\n"
        "KELLY: Yes, with full training recipes and an Apache license, matching big proprietary systems on coding.\n"
        "MATTHEW: That gives smaller engineering teams a serious local option.\n"
    )
    turns = podcast.validate_story_dialogue(script_lines, brief, HOSTS)
    assert turns is not None and len(turns) == 4
    assert [t.speaker for t in turns] == [1, 0, 1, 0]


def test_yesterdays_opening_is_fetched_and_passed_to_ai(cfg):
    store = FakeStore()
    store.insert("podcast_clips", {
        "date": "2026-10-26",
        "hosts": "matthew_reference+kelly_reference",
        "clip_key": "pod_open_1",
        "text": "This is Hark Daily. Yesterday's tagline.",
        "duration": 8.0,
        "audio_path": "podcast/2026-10-26/pod_open_1.mp3",
        "writer": "m1",
    })
    yest = podcast.fetch_yesterdays_opening(store, "2026-10-27", "matthew_reference+kelly_reference")
    assert yest == "This is Hark Daily. Yesterday's tagline."

    captured_payloads = []

    def handler(req):
        user_msg = json.loads(req.content)["messages"][1]["content"]
        captured_payloads.append(json.loads(user_msg))
        return _ok(_ai_json())(req)

    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("m1",))
    podcast.write_pieces(
        c, podcast.plan_pieces(SCRIPTS), HOSTS, "2026-10-27",
        client=_client(handler), yesterdays_opening=yest,
    )
    assert captured_payloads and captured_payloads[0].get("yesterdays_opening") == yest


def test_expanded_banned_phrases_and_hark_daily_brand_templates():
    assert "strap in" not in podcast.clean_slop("Strap in, here are the numbers.").lower()
    assert "great point" not in podcast.clean_slop("That's a great point, Matthew.").lower()
    assert "welcome back everyone" not in podcast.clean_slop("Welcome back everyone to the show.").lower()
    assert "fascinating" not in podcast.clean_slop("That is fascinating news.").lower()
    for tmpl in podcast.OPEN_TEMPLATES + podcast.OPEN_TEMPLATES_CA + podcast.OPEN_TEMPLATES_US + podcast.OPEN_TEMPLATES_IN:
        joined = " ".join(t for _, t in tmpl)
        assert "Hark Daily" in joined
        assert "Welcome back everyone" not in joined
    for tmpl in podcast.CLOSE_TEMPLATES:
        joined = " ".join(t for _, t in tmpl)
        assert "Hark Daily" in joined


# ------------------------------------------------------------------ Unified Improvement Plan Tests
def test_solo_format_validation_and_fallback():
    brief_matthew = {
        "story_id": "test-solo-1",
        "section": "markets",
        "rank": 1,
        "sober": True,
        "story_format": "solo_matthew",
        "headline": "Markets hit new record high today.",
        "facts": [{"id": "F1", "fact": "Markets hit new record high today."},
                  {"id": "F2", "fact": "Tech stocks led the rally across global exchanges."}],
    }
    # Solo Matthew: speaker 0 only (needs >= 18 words total)
    turns_matthew = [
        {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Markets closed at fresh record highs today following strong tech sector earnings."},
        {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Tech shares drove the broad gains across North American exchanges."},
    ]
    res_m = podcast.validate_story_dialogue({"turns": turns_matthew}, brief_matthew, HOSTS)
    assert res_m is not None
    assert len(res_m) == 2
    assert all(t.speaker == 0 for t in res_m)

    # Solo Matthew rejects speaker 1 (Kelly)
    turns_bad = [
        {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "Markets closed at fresh record highs today following strong tech sector earnings."},
    ]
    assert podcast.validate_story_dialogue({"turns": turns_bad}, brief_matthew, HOSTS) is None

    # Solo Kelly: speaker 1 only (needs >= 18 words total)
    brief_kelly = dict(brief_matthew, story_format="solo_kelly")
    turns_kelly = [
        {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "Markets closed at fresh record highs today following strong tech sector earnings."},
        {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Tech shares drove the broad gains across North American exchanges."},
    ]
    res_k = podcast.validate_story_dialogue({"turns": turns_kelly}, brief_kelly, HOSTS)
    assert res_k is not None
    assert len(res_k) == 2
    assert all(t.speaker == 1 for t in res_k)

    # Fallback generates solo dialogue cleanly
    fb_m = podcast.fallback_story_dialogue(
        {"id": "s1", "section": "markets", "rank": 1, "headline": "Nifty surges", "summary": "Index reaches new high", "source": "Bloomberg"},
        HOSTS,
    )
    assert len(fb_m.turns) >= 1
    # Check fallback format logic


def test_lead_takeaway_format_validation():
    brief = {
        "story_id": "test-2turn-1",
        "section": "top",
        "rank": 2,
        "sober": False,
        "story_format": "lead_takeaway",
        "headline": "New battery tech doubles electric vehicle range.",
        "facts": [{"id": "F1", "fact": "New battery tech doubles electric vehicle range."},
                  {"id": "F2", "fact": "Mass production begins next spring."}],
    }
    turns = [
        {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "Engineers just unveiled a new battery design that promises double the range."},
        {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Production begins next spring, so we will see commercial rollout soon."},
    ]
    res = podcast.validate_story_dialogue({"turns": turns}, brief, HOSTS)
    assert res is not None
    assert len(res) == 2
    assert {t.speaker for t in res} == {0, 1}


def test_sentence_length_ceiling_for_tts_pacing():
    brief = {
        "story_id": "test-len-1",
        "section": "top",
        "rank": 1,
        "sober": False,
        "story_format": "explainer_reactions",
        "headline": "Headline.",
        "facts": [{"id": "F1", "fact": "Headline."}],
    }
    # Turn with an individual sentence of 28 words (> 24 ceiling)
    long_sentence = (
        "This is an extremely long sentence that continues on and on without any punctuation or stopping "
        "because someone wrote a massive run-on sentence that severely slows down the neural voice model."
    )
    assert len(long_sentence.split()) > 24
    turns_bad = [
        {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": long_sentence},
        {"speaker": "b", "purpose": "reaction", "fact_refs": ["F1"], "text": "Right."},
    ]
    assert podcast.validate_story_dialogue({"turns": turns_bad}, brief, HOSTS) is None

    # Sentence under 24 words passes (needs >= 20 words across turns)
    short_sentence = "This is a clean, punchy spoken lead sentence for neural text to speech."
    turns_ok = [
        {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": short_sentence},
        {"speaker": "b", "purpose": "reaction", "fact_refs": ["F1"], "text": "Right, that makes total sense and sounds very natural."},
    ]
    assert podcast.validate_story_dialogue({"turns": turns_ok}, brief, HOSTS) is not None


def test_profanity_rejection_in_story_dialogue():
    brief = {
        "story_id": "test-profanity-1",
        "section": "tech",
        "rank": 1,
        "sober": False,
        "headline": "Music news.",
        "facts": [{"id": "F1", "fact": "Band releases hardcore record."}],
    }
    turns_vulgar = [
        {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "Have you heard the new album?"},
        {"speaker": "a", "purpose": "reaction", "fact_refs": ["F1"], "text": "Who the fuck is going to beat that?"},
    ]
    assert podcast.validate_story_dialogue({"turns": turns_vulgar}, brief, HOSTS) is None


def test_synthesise_story_dialogue_wav_and_pace_temp_honest_cache(tmp_path, monkeypatch):
    monkeypatch.setenv("CHATTERBOX_VARIANT", "turbo")
    monkeypatch.setenv("VOICE_TOPIC_MODULATION", "false")
    recorded_calls = []

    async def mock_synth(client, base, text, voice, attempts=3, *, pace=None, temperature=None, fmt="mp3", **kwargs):
        recorded_calls.append({"text": text, "voice": voice, "pace": pace, "temp": temperature, "fmt": fmt})
        return b"RIFFmockwavdata12345678", 1.5

    import app.storypack as sp
    from unittest.mock import patch

    turns = [
        podcast.DialogueTurn(speaker=0, text="Matthew leads with steady pace.", purpose="lead", fact_refs=["F1"], pause_after=0.4),
        podcast.DialogueTurn(speaker=1, text="Kelly replies with lively energy.", purpose="context", fact_refs=["F2"], pause_after=0.3),
        podcast.DialogueTurn(speaker=1, text="Wait really?", purpose="reaction", fact_refs=["F2"], pause_after=0.28),
    ]
    dialogue = podcast.StoryDialogue(
        story_id="s1", section="top", headline="Headline", summary="Summary", turns=turns, writer="test", story_format="conversational_dialogue"
    )

    with patch.object(sp, "synthesise", side_effect=mock_synth):
        async def run_synth():
            async with httpx.AsyncClient() as client:
                return await podcast.synthesise_story_dialogue(
                    client, "http://voice", dialogue, ("matthew_reference", "kelly_reference"), cache_dir=tmp_path
                )

        mp3_bytes, dur, marks = run(run_synth())
        assert mp3_bytes is not None
        assert dur > 0
        assert len(marks) == 3
        # Check that format requested is 'wav'
        assert all(c["fmt"] == "wav" for c in recorded_calls)
        # Check Matthew pace=0.93, Kelly pace=0.97, reaction pace=0.98
        assert recorded_calls[0]["pace"] == 0.93
        assert recorded_calls[0]["temp"] == 0.82
        assert recorded_calls[1]["pace"] == 0.97
        assert recorded_calls[1]["temp"] == 0.88
        assert recorded_calls[2]["pace"] == 0.98
        assert recorded_calls[2]["temp"] == 0.90
        # Check cache files written with .wav and .json
        cached_wavs = list((tmp_path / "podcast_turns").glob("*.wav"))
        assert len(cached_wavs) == 3


def test_facts_deduplication_and_fallback_anti_repetition():
    story = {
        "section": "tech_us",
        "rank": 3,
        "headline": "Here’s the full text of Jensen Huang’s memo to Nvidia",
        "source": "The Verge",
        "summary": "On Sunday, Nvidia announced it was launching an investigation into CEO Jensen Huang’s relationship with Alice Huang, an AI executive.",
        "article_text": "On Sunday, Nvidia announced it was launching an investigation into CEO Jensen Huang’s relationship with Alice Huang, an AI executive."
    }
    brief = podcast.build_story_brief(story)
    # Check that facts do NOT contain duplicates between normalized summary and article_text
    facts_text = [f["fact"] for f in brief["facts"]]
    assert len(facts_text) == len(set(f.lower() for f in facts_text))

    # Test fallback dialogue does not duplicate turns and never emits robotic filler
    dial = podcast.fallback_story_dialogue(story, HOSTS)
    assert len(dial.turns) >= 2
    # Ensure Turn 1 and Turn 2 are never identical
    assert dial.turns[0].text.lower().rstrip(".") != dial.turns[1].text.lower().rstrip(".")
    for turn in dial.turns:
        low = turn.text.lower()
        assert "reporting from" not in low
        assert "reporting there from" not in low
        assert "that comes from" not in low
        assert "key developments we are tracking" not in low
        assert "here is what is developing" not in low


def test_same_topic_consecutive_stories_strip_false_turning_now_to_prefix():
    shared = podcast._shared_topic_terms(
        "China Rejects Espionage Claims Involving Nvidia C.E.O. Jensen Huang",
        "Nvidia C.E.O. Admits Relationship With Suspected Chinese Spy, and Stephen Miller Takes the Reins",
    )
    assert "nvidia" in shared

    brief = podcast.build_story_brief({
        **SAMPLE_STORY,
        "section": "top_us",
        "rank": 4,
        "title": "Nvidia C.E.O. Admits Relationship With Suspected Chinese Spy",
    })
    brief["story_format"] = "question_led"
    brief["shared_prev_terms"] = shared

    raw_turns = {
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Turn now to Nvidia, where C E O Jensen Huang has admitted to a relationship with a suspected Chinese spy."},
            {"speaker": "b", "purpose": "question", "fact_refs": ["F2"], "text": "How does the board even begin to handle something like that?"},
        ]
    }
    validated = podcast.validate_story_dialogue(raw_turns, brief, HOSTS)
    assert validated is not None
    assert not validated[0].text.lower().startswith("turn now to nvidia")
    assert validated[0].text.startswith("Also at Nvidia,")


def test_clean_existing_script_filters_fragments_and_placeholders():
    from scripts.regen_story import clean_existing_script

    # Truncated stub followed by full sentence
    corrupt_script = (
        "[Matthew] A memo circulated earlier this year claimed that technology executive Alice Huang was recruited by China’s Ministry of State Security to spy o "
        "[Matthew] A memo circulated earlier this year claimed that technology executive Alice Huang was recruited by China’s Ministry of State Security to spy on Nvidia C E O Jensen Huang, according to multiple media reports."
    )
    cleaned = clean_existing_script(corrupt_script)
    assert "to spy o A memo" not in cleaned
    assert "to spy o " not in cleaned
    assert cleaned.startswith("A memo circulated earlier this year claimed that technology executive Alice Huang was recruited by China’s Ministry of State Security to spy on Nvidia C E O Jensen Huang")
    # Boilerplate placeholder filtering
    placeholder = "[Matthew] Full details on that story are available from New York Times · Top stories."
    assert clean_existing_script(placeholder) == ""


def test_metadata_headers_and_noise_are_stripped_from_facts_and_brief():
    from app.summarizer import strip_metadata_noise
    raw_article = (
        "NASA reveals bold new plan to return astronauts to the Moon in 2028\n"
        "- Date:\n- November 9, 2026\n- Source:\n- NASA\n- Summary:\n"
        "- NASA has revealed an accelerated plan to land astronauts on the Moon in 2028, "
        "with SpaceX and Blue Origin developing competing lunar landers and a crucial orbital test scheduled for 2027."
    )
    cleaned = strip_metadata_noise(raw_article)
    assert "- Date:" not in cleaned
    assert "Source:" not in cleaned
    assert "Summary:" not in cleaned
    assert "NASA has revealed an accelerated plan" in cleaned

    brief = podcast.build_story_brief({
        "section": "science",
        "rank": 1,
        "title": "NASA reveals bold new plan to return astronauts to the Moon in 2028",
        "summary": "NASA reveals bold new plan to return astronauts to the Moon in 2028, Date:, November 9, 2026, Source:, NASA, Summary:, NASA has revealed an accelerated plan to land astronauts on the Moon in 2028.",
        "article_text": raw_article,
    })
    for f in brief["facts"]:
        fact_text = f["fact"]
        assert "Date:," not in fact_text
        assert "Source:," not in fact_text
        assert "Summary:," not in fact_text


def test_anti_iteration_prevents_repeating_staying_with_consecutively():
    brief = podcast.build_story_brief({
        **SAMPLE_STORY,
        "section": "top_us",
        "rank": 4,
        "title": "Nvidia C.E.O. Admits Relationship With Suspected Chinese Spy",
    })
    brief["story_format"] = "question_led"
    # Previous story opened with "Staying with Nvidia for a moment..."
    brief["prev_lead"] = "Staying with Nvidia for a moment, China is now officially pushing back."

    raw_turns = {
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Staying with Nvidia for a moment, this story just took an even sharper turn."},
            {"speaker": "b", "purpose": "question", "fact_refs": ["F2"], "text": "How much further does this leadership fallout reach across the broader tech sector?"},
        ]
    }
    validated = podcast.validate_story_dialogue(raw_turns, brief, HOSTS)
    assert validated is not None
    # Verifies that "Staying with Nvidia for a moment," was stripped/rewritten so it doesn't repeat!
    assert not validated[0].text.lower().startswith("staying with nvidia for a moment")
    assert validated[0].text.startswith("This story just took an even sharper turn")


def test_unbound_story_lead_detection():
    h = "Heated Rivalry could be getting 2 more seasons and a movie, sources say"
    # Unbound openers missing the entity
    assert podcast.is_unbound_story_lead("Sources say the series will get two more seasons and a movie.", h) is True
    assert podcast.is_unbound_story_lead("The series will get two more seasons and a movie.", h) is True
    assert podcast.is_unbound_story_lead("Sources say that the drama could wrap up with a movie.", h) is True
    assert podcast.is_unbound_story_lead("They are reportedly planning two more seasons.", h) is True
    assert podcast.is_unbound_story_lead("He said the show will film in Montreal.", h) is True

    # Valid openers that name the entity
    assert podcast.is_unbound_story_lead("Sources say Heated Rivalry will get two more seasons.", h) is False
    assert podcast.is_unbound_story_lead("The series Heated Rivalry is getting two more seasons.", h) is False
    assert podcast.is_unbound_story_lead("Heated Rivalry could be getting two more seasons and a movie.", h) is False


def test_validate_story_dialogue_rejects_unbound_story_lead():
    brief = {
        "story_id": "ent-1",
        "section": "entertainment",
        "rank": 2,
        "sober": False,
        "story_format": "lead_takeaway",
        "headline": "Heated Rivalry could be getting 2 more seasons and a movie, sources say",
        "facts": [
            {"id": "F1", "fact": "Heated Rivalry could be getting 2 more seasons and a movie, sources say"},
            {"id": "F2", "fact": "Each season will be six episodes and finish filming by early December."},
        ],
    }
    # Turn 1 missing subject entity
    bad_dialogue = {
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Sources say the series will get two more seasons and a movie."},
            {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Each season will be six episodes and finish filming by early December."},
        ]
    }
    assert podcast.validate_story_dialogue(bad_dialogue, brief, HOSTS) is None

    # Turn 1 naming subject entity explicitly
    good_dialogue = {
        "turns": [
            {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Sources say Heated Rivalry could be getting two more seasons and a movie."},
            {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Each season will be six episodes and finish filming by early December."},
        ]
    }
    validated = podcast.validate_story_dialogue(good_dialogue, brief, HOSTS)
    assert validated is not None
    assert "Heated Rivalry" in validated[0].text


def test_fallback_story_dialogue_prevents_unbound_opener():
    story = {
        "section": "entertainment",
        "rank": 2,
        "headline": "Heated Rivalry could be getting 2 more seasons and a movie, sources say",
        "source": "Deadline",
        "summary": "Sources say the series will get two more seasons and a movie. Each season will be six episodes and finish filming by early December. Jacob Tierney often jokes he works at lightning speed when producing.",
    }
    dial = podcast.fallback_story_dialogue(story, HOSTS)
    assert len(dial.turns) >= 2
    # Turn 1 must name Heated Rivalry from the headline because body_fact[0] is unbound
    assert "Heated Rivalry" in dial.turns[0].text
    # Turn 2 should take the next informative fact rather than repeating the redundant headline
    assert "early December" in dial.turns[1].text


def test_strip_metadata_noise_preserves_sources_say():
    from app.summarizer import strip_metadata_noise
    line = "Sources say the series will get two more seasons and a movie."
    cleaned = strip_metadata_noise(line)
    assert cleaned == line
    assert "Sources say" in cleaned

    # Genuine metadata labels should still be stripped
    meta = "Source: Reuters\nAuthor: Jane Doe\nDate: Nov 10, 2026\nReal news story begins here."
    cleaned_meta = strip_metadata_noise(meta)
    assert "Real news story begins here." in cleaned_meta
    assert "Source: Reuters" not in cleaned_meta
    assert "Author: Jane Doe" not in cleaned_meta


def test_strip_speaker_prefix_removes_labels_and_preserves_prose():
    assert podcast.strip_speaker_prefix("Kelly: Vladislav Tretiak says it will seek compensation.") == (
        "Vladislav Tretiak says it will seek compensation."
    )
    assert podcast.strip_speaker_prefix("[Matthew] **Matthew:** Ottawa confirmed Russian players won't compete.") == (
        "Ottawa confirmed Russian players won't compete."
    )
    assert podcast.strip_speaker_prefix("**Kelly**: The government is standing firm.") == (
        "The government is standing firm."
    )
    assert podcast.strip_speaker_prefix("Speaker B: the government is standing firm.") == (
        "The government is standing firm."
    )
    assert podcast.strip_speaker_prefix("Kelly:") == ""
    # Genuine prose containing host names or determiner 'A' must stay untouched
    assert podcast.strip_speaker_prefix("Kelly, what do you think about Ottawa?") == (
        "Kelly, what do you think about Ottawa?"
    )
    assert podcast.strip_speaker_prefix("Matthew Perry was remembered at the tribute.") == (
        "Matthew Perry was remembered at the tribute."
    )
    assert podcast.strip_speaker_prefix("A federal report was released today.") == (
        "A federal report was released today."
    )


def test_validate_and_format_and_synth_strip_speaker_prefixes():
    brief = {
        "story_id": "sports-21",
        "section": "sports",
        "rank": 1,
        "sober": False,
        "story_format": "back_and_forth",
        "headline": "Russian federation head Tretiak says it will seek compensation",
        "facts": [
            {"id": "F1", "fact": "Vladislav Tretiak says the Russian hockey federation will seek compensation."},
            {"id": "F2", "fact": "Ottawa confirmed Russian players will not be permitted to compete."},
        ],
    }
    raw_turns = {
        "turns": [
            {
                "speaker": "b",
                "purpose": "lead",
                "fact_refs": ["F1"],
                "text": "Kelly: Vladislav Tretiak, the Russian hockey federation chief, says they will demand compensation if Canada blocks their World Juniors team from playing in Alberta.",
            },
            {
                "speaker": "a",
                "purpose": "context",
                "fact_refs": ["F2"],
                "text": "Matthew: Ottawa confirmed Russian players won't be permitted to compete, even with valid visas, despite the arbitration panel ordering Russia's reinstatement.",
            },
        ]
    }
    validated = podcast.validate_story_dialogue(raw_turns, brief, HOSTS)
    assert validated is not None
    assert validated[0].text == (
        "Vladislav Tretiak, the Russian hockey federation chief, says they will demand compensation if Canada blocks their World Juniors team from playing in Alberta."
    )
    assert validated[1].text == (
        "Ottawa confirmed Russian players won't be permitted to compete, even with valid visas, despite the arbitration panel ordering Russia's reinstatement."
    )

    script = podcast.format_dialogue_transcript(
        [
            podcast.DialogueTurn(speaker=1, text="Kelly: The government is standing firm."),
            podcast.DialogueTurn(speaker=0, text="[Matthew] Ottawa rejected the appeal."),
        ],
        HOSTS,
    )
    assert script == "[Kelly] The government is standing firm.\n[Matthew] Ottawa rejected the appeal."

    piece_turns = podcast.validate_turns(
        [
            {"speaker": "a", "text": "Matthew: Welcome to Hark Daily."},
            {"speaker": "b", "text": "[Kelly] Kelly: We're glad you're with us."},
        ],
        "open",
        hosts=HOSTS,
    )
    assert piece_turns == [(0, "Welcome to Hark Daily."), (1, "We're glad you're with us.")]


def test_synthesise_story_dialogue_strips_speaker_prefix_before_tts(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock
    from app import storypack, audio as audio_mod

    sent_texts = []

    async def fake_synth(http, base, text, voice_id, **kwargs):
        sent_texts.append(text)
        return b"WAVDATA", 1.5

    monkeypatch.setattr(storypack, "synthesise", fake_synth)
    monkeypatch.setattr(audio_mod, "decode_audio", lambda b, sr=24000, fallback_duration=1.2: b)
    monkeypatch.setattr(audio_mod, "stitch_turns", lambda decoded, sr=24000: (type("A", (), {"size": 24000})(), [(0.0, 1.0), (1.0, 2.0)]))
    monkeypatch.setattr(audio_mod, "encode_mp3", lambda combined, sr=24000: b"MP3")

    diag = podcast.StoryDialogue(
        story_id="s1",
        section="sports",
        headline="Test",
        summary="Test",
        turns=[
            podcast.DialogueTurn(speaker=1, text="Kelly: First spoken sentence."),
            podcast.DialogueTurn(speaker=0, text="Matthew: Second spoken sentence."),
        ],
    )
    asyncio.run(
        podcast.synthesise_story_dialogue(
            AsyncMock(), "https://voice.example", diag, ("matthew_reference", "kelly_reference")
        )
    )
    assert sent_texts == ["First spoken sentence.", "Second spoken sentence."]


def test_openers_and_closers_ban_and_scrub_weekdays_and_day_locked_words(cfg):
    import re

    forbidden = re.compile(r"\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|today's|tomorrow)\b", re.I)
    assert "{weekday}" not in podcast.SYSTEM_PROMPT
    for tmpl in podcast.OPEN_TEMPLATES + podcast.OPEN_TEMPLATES_CA + podcast.OPEN_TEMPLATES_US + podcast.OPEN_TEMPLATES_IN + podcast.CLOSE_TEMPLATES:
        joined = " ".join(t for _, t in tmpl)
        assert not forbidden.search(joined), f"Unexpected temporal reference in template: {joined}"

    c = dataclasses.replace(cfg, groq_api_key="k", groq_models=("m1",))
    ai_payload = _ai_json(
        open=[
            [
                {"speaker": "a", "text": "Happy Tuesday! It is Tuesday, and today's markets are moving."},
                {"speaker": "b", "text": "And for Tuesday morning, we are watching tech."},
            ]
        ] * 3,
        open_ca=[
            {"speaker": "a", "text": "From Hark Daily, I am Matthew alongside Kelly."},
            {"speaker": "b", "text": "Looking at the news for today across Canada."},
        ],
        close=[
            [
                {"speaker": "a", "text": "That wraps up Tuesday's brief."},
                {"speaker": "b", "text": "See you tomorrow morning on Hark Daily."},
            ]
        ] * 2,
    )
    written, problems = podcast.write_pieces(c, podcast.plan_pieces(SCRIPTS), HOSTS, "2026-10-27", client=_client(_ok(ai_payload)))
    assert problems == []
    for key in ("pod_open_1", "pod_open_ca_1", "pod_close_1"):
        spoken = podcast.transcript(written[key].turns)
        assert not forbidden.search(spoken), f"{key} leaked temporal reference: {spoken}"


def test_story_prompt_templates_render_host_names():
    from app.podcast_prompts import BATCH_STORY_DIALOGUE_PROMPT

    rendered_single = podcast.STORY_DIALOGUE_PROMPT.format(
        a="Matthew", b="Kelly", source="Reuters",
        tag_instruction="No tags.", lead_instruction="Lead Host: Matthew",
        format_instruction="Format.", transition_instruction="Open.",
        lead_speaker="a", co_speaker="b", shape_instruction="JSON.",
    )
    rendered_batch = BATCH_STORY_DIALOGUE_PROMPT.format(a="Matthew", b="Kelly")
    for text in (rendered_single, rendered_batch):
        assert "{a}" not in text and "{b}" not in text
        assert "Matthew" in text and "Kelly" in text


def test_generate_section_dialogues_batches_in_one_call_and_isolates_fallback(cfg, monkeypatch):
    monkeypatch.setattr(podcast, "_agy_bin", lambda: "/usr/local/bin/agy")
    monkeypatch.setattr(
        "app.podcast_dialogue.select_story_format",
        lambda section, rank, sober=False, previous_format=None: ("lead_takeaway", "Format lead takeaway"),
    )

    stories = [
        {
            "id": "top-1",
            "section": "top",
            "rank": 1,
            "title": "Shopify posts higher quarterly revenue on merchant growth",
            "source": "Reuters",
            "summary": "Shopify reported higher quarterly revenue as more merchants joined its platform.",
        },
        {
            "id": "top-2",
            "section": "top",
            "rank": 2,
            "title": "Nokia expands fifth generation network gear deal in Canada",
            "source": "Bloomberg",
            "summary": "Nokia signed a multi year agreement to supply telecom equipment across Canada.",
        },
        {
            "id": "top-3",
            "section": "top",
            "rank": 3,
            "title": "Tesla updates driver software for winter highway braking",
            "source": "AP",
            "summary": "Tesla released a winter software update improving regenerative braking response.",
        },
    ]

    llm_calls: list[list[dict]] = []

    def fake_generate(client, *, model, url, token, provider, messages, **kwargs):
        llm_calls.append(messages)
        if len(llm_calls) == 1:
            return json.dumps({
                "top-1": {
                    "summary": "Shopify grew quarterly revenue as new merchants joined the platform.",
                    "turns": [
                        {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Shopify posted stronger quarterly revenue this quarter as thousands of new merchants joined the platform."},
                        {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "That steady merchant growth keeps their e-commerce momentum moving nicely forward right now."},
                    ],
                },
                # Intentionally make top-2 invalid (empty turns) to verify single-story fallback only for top-2
                "top-2": {"summary": "Invalid empty.", "turns": []},
                "top-3": {
                    "summary": "Tesla pushed a winter software update for highway braking.",
                    "turns": [
                        {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Tesla rolled out a winter software update focused on improving highway braking performance."},
                        {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Cold weather drivers will really appreciate smoother regenerative response on icy roads."},
                    ],
                },
            })
        return json.dumps({
            "summary": "Nokia expanded its Canadian telecom network equipment deal.",
            "turns": [
                {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "Nokia expanded its multi year telecom network equipment agreement across Canada today."},
                {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Telecom carriers are locking in major multi year hardware upgrades across regions."},
            ],
        })

    monkeypatch.setattr("app.llm.generate_chat_text", fake_generate)
    c = dataclasses.replace(cfg, agy_enabled=True, agy_model="gemini-4-hydrogen-low")
    out = podcast.generate_section_dialogues(c, stories, HOSTS)

    assert len(out) == 3
    # 1 batched call for all 3 stories + 1 targeted retry only for invalid top-2
    assert len(llm_calls) == 2
    assert "Shopify" in out[0].turns[0].text
    assert "Nokia" in out[1].turns[0].text
    assert "Tesla" in out[2].turns[0].text

    # Re-running hits disk cache for all 3 stories -> 0 additional LLM calls
    cached_out = podcast.generate_section_dialogues(c, stories, HOSTS)
    assert len(llm_calls) == 2
    assert len(cached_out) == 3


def test_generate_section_dialogues_retries_agy_on_empty_conversation_id(cfg, monkeypatch):
    monkeypatch.setattr(podcast, "_agy_bin", lambda: "/usr/local/bin/agy")
    monkeypatch.setattr(
        "app.podcast_dialogue.select_story_format",
        lambda section, rank, sober=False, previous_format=None: ("lead_takeaway", "Format lead takeaway"),
    )

    stories = [
        {
            "id": "retry-1",
            "section": "top",
            "rank": 1,
            "title": "Shopify posts higher quarterly revenue on merchant growth",
            "source": "Reuters",
            "summary": "Shopify reported higher quarterly revenue as more merchants joined its platform.",
        },
        {
            "id": "retry-2",
            "section": "top",
            "rank": 2,
            "title": "Nokia expands fifth generation network gear deal in Canada",
            "source": "Bloomberg",
            "summary": "Nokia signed a multi year agreement to supply telecom equipment across Canada.",
        },
    ]

    attempts: list[str] = []
    sleeps: list[float] = []

    def fake_generate(client, *, model, url, token, provider, messages, **kwargs):
        attempts.append(provider)
        if len(attempts) == 1:
            raise RuntimeError("agy CLI failed: error: failed to start conversation: backend returned an empty conversation id")
        return json.dumps({
            "retry-1": {
                "summary": "Shopify grew quarterly revenue as new merchants joined the platform.",
                "turns": [
                    {"speaker": "a", "purpose": "lead", "fact_refs": ["F1"], "text": "Shopify posted stronger quarterly revenue this quarter as thousands of new merchants joined the platform."},
                    {"speaker": "b", "purpose": "takeaway", "fact_refs": ["F2"], "text": "That steady merchant growth keeps their e-commerce momentum moving nicely forward right now."},
                ],
            },
            "retry-2": {
                "summary": "Nokia expanded its Canadian telecom network equipment deal.",
                "turns": [
                    {"speaker": "b", "purpose": "lead", "fact_refs": ["F1"], "text": "Nokia expanded its multi year telecom network equipment agreement across Canada today."},
                    {"speaker": "a", "purpose": "takeaway", "fact_refs": ["F2"], "text": "Telecom carriers are locking in major multi year hardware upgrades across regions."},
                ],
            },
        })

    monkeypatch.setattr("app.llm.generate_chat_text", fake_generate)
    c = dataclasses.replace(cfg, agy_enabled=True, agy_model="gemini-helium-low")
    out = podcast.generate_section_dialogues(c, stories, HOSTS, sleep=sleeps.append)

    assert len(out) == 2
    assert attempts == ["AntigravityCLI", "AntigravityCLI"]
    assert sleeps == [2.0]


def test_topic_voice_modulation_adapts_by_section_when_enabled(tmp_path, monkeypatch):
    from unittest.mock import patch
    from app.config import Config
    import app.storypack as sp

    monkeypatch.delenv("CHATTERBOX_VARIANT", raising=False)
    monkeypatch.delenv("VOICE_TOPIC_MODULATION", raising=False)
    assert podcast.topic_modulation_enabled() is True
    assert Config().podcast_batch_dialogues is True

    sober_prof = podcast.voice_profile_for_turn("politics", 0, headline="Lawmakers debate budget", summary="")
    tech_prof = podcast.voice_profile_for_turn("tech", 1, headline="Chip maker unveils release", summary="")
    ent_prof = podcast.voice_profile_for_turn("entertainment", 1, headline="Festival announces lineup", summary="")
    react_prof = podcast.voice_profile_for_turn("entertainment", 1, purpose="reaction", word_count=2)

    assert ent_prof == tech_prof  # Entertainment routes to upbeat mood
    assert sober_prof["exaggeration"] < ent_prof["exaggeration"]
    assert sober_prof["cfg_weight"] < ent_prof["cfg_weight"]
    assert sober_prof["pace"] < ent_prof["pace"]
    assert react_prof["exaggeration"] > ent_prof["exaggeration"]
    assert react_prof["pace"] <= 0.93

    recorded = []

    async def mock_synth(client, base, text, voice, attempts=3, **kwargs):
        recorded.append(kwargs)
        return b"RIFFmockwavdata12345678", 1.2

    dialogue = podcast.StoryDialogue(
        story_id="ent-1",
        section="entertainment",
        headline="Festival announces lineup",
        summary="Festival announces summer lineup.",
        turns=[
            podcast.DialogueTurn(speaker=0, text="Matthew sets up the headline with detail.", purpose="lead", fact_refs=["F1"], pause_after=0.4),
            podcast.DialogueTurn(speaker=1, text="Kelly jumps in with lively context.", purpose="takeaway", fact_refs=["F1"], pause_after=0.3),
        ],
    )
    with patch.object(sp, "synthesise", side_effect=mock_synth):
        async def run_synth():
            async with httpx.AsyncClient() as client:
                return await podcast.synthesise_story_dialogue(
                    client, "http://voice", dialogue, ("matthew_reference", "kelly_reference"), cache_dir=tmp_path
                )

        run(run_synth())
        assert len(recorded) == 2
        assert recorded[0]["cfg_weight"] == 0.32
        assert recorded[0]["exaggeration"] == 0.42
        assert recorded[0]["pace"] == 0.90
        assert recorded[1]["cfg_weight"] == 0.38
        assert recorded[1]["exaggeration"] == 0.68
        assert recorded[1]["pace"] == 0.93
        assert recorded[0]["exaggeration"] < recorded[1]["exaggeration"]
        assert recorded[0]["cfg_weight"] < recorded[1]["cfg_weight"]


def test_prefetch_section_turn_audio_populates_cache_and_reuses(tmp_path, monkeypatch):
    from unittest.mock import patch
    import app.storypack as sp

    monkeypatch.setenv("VOICE_BACKEND", "qwen3_mlx")
    dialogues = [
        podcast.StoryDialogue(
            story_id="s1",
            section="tech",
            headline="Story one",
            summary="Summary one.",
            turns=[
                podcast.DialogueTurn(speaker=0, text="Matthew opens story one.", purpose="lead", fact_refs=["F1"], pause_after=0.3),
                podcast.DialogueTurn(speaker=1, text="Kelly reacts to story one.", purpose="takeaway", fact_refs=["F1"], pause_after=0.3),
            ],
        ),
        podcast.StoryDialogue(
            story_id="s2",
            section="tech",
            headline="Story two",
            summary="Summary two.",
            turns=[
                podcast.DialogueTurn(speaker=0, text="Matthew opens story two.", purpose="lead", fact_refs=["F1"], pause_after=0.3),
                podcast.DialogueTurn(speaker=1, text="Kelly reacts to story two.", purpose="takeaway", fact_refs=["F1"], pause_after=0.3),
            ],
        ),
    ]

    batch_calls = []

    async def fake_batch(client, base, texts, voice, **kwargs):
        batch_calls.append((voice, list(texts)))
        return [(f"<wav:{voice}:{i}>".encode(), 1.5) for i in range(len(texts))]

    async def unexpected_single(*args, **kwargs):
        raise AssertionError("Single-turn synthesise should not be called after batch prefetch")

    with patch.object(sp, "synthesise_batch", side_effect=fake_batch), patch.object(
        sp, "synthesise", side_effect=unexpected_single
    ):
        async def run_flow():
            async with httpx.AsyncClient() as client:
                count = await podcast.prefetch_section_turn_audio(
                    client, "http://voice", dialogues, ("matthew_reference", "kelly_reference"), cache_dir=tmp_path
                )
                assert count == 4
                for d in dialogues:
                    await podcast.synthesise_story_dialogue(
                        client, "http://voice", d, ("matthew_reference", "kelly_reference"), cache_dir=tmp_path
                    )

        run(run_flow())

    # 2 grouped batch calls: one for Matthew's 2 turns, one for Kelly's 2 turns.
    assert len(batch_calls) == 2
    assert {v for v, _ in batch_calls} == {"matthew_reference", "kelly_reference"}
    assert all(len(ts) == 2 for _, ts in batch_calls)


def test_mlx_voice_profiles_and_effective_pauses_adapt_by_topic(monkeypatch):
    monkeypatch.setenv("VOICE_BACKEND", "qwen3_mlx")

    sober_v = podcast.voice_profile_for_turn("politics", 0, headline="Parliament debates budget", summary="")
    markets_v = podcast.voice_profile_for_turn("markets", 0, headline="Stocks edge higher", summary="")
    ai_v = podcast.voice_profile_for_turn("ai", 0, headline="New open model launches", summary="")
    sports_v = podcast.voice_profile_for_turn("sports", 0, headline="Finals set for weekend", summary="")

    sober_m = podcast.voice_profile_for_turn("politics", 1, headline="Parliament debates budget", summary="")
    markets_m = podcast.voice_profile_for_turn("markets", 1, headline="Stocks edge higher", summary="")
    ai_m = podcast.voice_profile_for_turn("ai", 1, headline="New open model launches", summary="")
    sports_m = podcast.voice_profile_for_turn("sports", 1, headline="Finals set for weekend", summary="")

    assert sober_v["style"] == "sober"
    assert markets_v["style"] == ""
    assert sober_v["pace"] < markets_v["pace"] < ai_v["pace"] < sports_v["pace"]
    assert sober_m["pace"] < markets_m["pace"] < ai_m["pace"] < sports_m["pace"]
    # Vatzy is sped up modestly relative to his slower baseline; Mina stays at her original pace.
    assert sober_v["pace"] == 1.08 and markets_v["pace"] == 1.10 and ai_v["pace"] == 1.12 and sports_v["pace"] == 1.14
    assert sober_m["pace"] < 1.0 < markets_m["pace"] < ai_m["pace"] < sports_m["pace"]
    assert markets_m["pace"] < markets_v["pace"]
    assert sober_v["temperature"] < markets_v["temperature"] < ai_v["temperature"] < sports_v["temperature"]
    assert sober_m["temperature"] < markets_m["temperature"] < ai_m["temperature"] < sports_m["temperature"]

    lead_turn = podcast.DialogueTurn(speaker=0, text="New chip plant opens this spring.", purpose="lead")
    react_turn = podcast.DialogueTurn(speaker=1, text="Wait, really?", purpose="reaction")
    sober_gap = podcast.effective_turn_pause(lead_turn, react_turn, section="politics")
    sports_gap = podcast.effective_turn_pause(lead_turn, react_turn, section="sports")
    assert 0.08 <= sports_gap < sober_gap <= 0.25

    q_turn = podcast.DialogueTurn(speaker=0, text="Why change the schedule now?", purpose="question")
    ctx_turn = podcast.DialogueTurn(speaker=1, text="Organizers cited travel times across regions.", purpose="context")
    assert podcast.effective_turn_pause(q_turn, ctx_turn, section="sports") < podcast.effective_turn_pause(
        q_turn, ctx_turn, section="politics"
    )



