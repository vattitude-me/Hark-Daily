"""Unit tests for QwenMLXVoice backend without loading GPU weights."""
from __future__ import annotations

import sys
from types import SimpleNamespace

import numpy as np
import soundfile as sf

from turbo_voice.qwen_mlx import QwenMLXVoice, _chunk_items
from turbo_voice.text import Pause, Say


def test_chunk_items_merges_micro_breath_spans_up_to_limit():
    items = [
        Say("First short sentence."),
        Pause(0.08),
        Say("Second short sentence."),
        Pause(0.55),
        Say("Third after beat."),
    ]
    merged = _chunk_items(items, max_words=45)
    assert merged == [
        Say("First short sentence. Second short sentence."),
        Pause(0.55),
        Say("Third after beat."),
    ]


def test_qwen_mlx_strips_tags_caches_reference_and_calls_generate(tmp_path, monkeypatch):
    clip = tmp_path / "matthew_reference.wav"
    txt = tmp_path / "matthew_reference.txt"
    sr = 24_000
    sf.write(str(clip), 0.1 * np.sin(np.linspace(0, 50, sr, dtype=np.float32)), sr)
    txt.write_text("Hello this is my reference recording.\n", encoding="utf-8")

    fake_mx = SimpleNamespace(
        float32="float32",
        array=lambda data, dtype=None: np.asarray(data, dtype=np.float32),
        eval=lambda *args: None,
        clear_cache=lambda: None,
    )
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=fake_mx))
    monkeypatch.setitem(sys.modules, "mlx.core", fake_mx)

    seen_calls: list[dict] = []

    class FakeModel:
        sample_rate = 24_000

        def generate(self, **kwargs):
            seen_calls.append(kwargs)
            yield SimpleNamespace(audio=0.1 * np.ones(12000, dtype=np.float32))

    voice = QwenMLXVoice(clip, model_id="fake/qwen")
    voice._model = FakeModel()

    audio, marks = voice.render("Wait, [chuckle] markets rose sharply today.", reference=clip)
    assert audio.size > 0
    assert len(marks) == 1
    assert len(seen_calls) == 1
    assert "[chuckle]" not in seen_calls[0]["text"]
    assert seen_calls[0]["ref_text"] == "Hello this is my reference recording."
    assert seen_calls[0]["lang_code"] == "English"

    # Second render reuses cached reference array without re-reading disk.
    voice.render("Stocks closed higher.", reference=clip)
    assert len(seen_calls) == 2
    assert seen_calls[0]["ref_audio"] is seen_calls[1]["ref_audio"]


def test_qwen_mlx_auto_transcribes_when_txt_missing(tmp_path, monkeypatch):
    clip = tmp_path / "kelly_reference.wav"
    sr = 24_000
    sf.write(str(clip), np.zeros(sr, dtype=np.float32), sr)

    fake_mx = SimpleNamespace(
        float32="float32",
        array=lambda data, dtype=None: np.asarray(data, dtype=np.float32),
        eval=lambda *args: None,
        clear_cache=lambda: None,
    )
    fake_whisper = SimpleNamespace(
        transcribe=lambda path, path_or_hf_repo=None: {"text": "  Testing   auto transcript.  "}
    )
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=fake_mx))
    monkeypatch.setitem(sys.modules, "mlx.core", fake_mx)
    monkeypatch.setitem(sys.modules, "mlx_whisper", fake_whisper)

    voice = QwenMLXVoice(clip, model_id="fake/qwen")
    _, ref_text = voice._load_reference(clip)
    assert ref_text == "Testing auto transcript."
    assert clip.with_suffix(".txt").read_text(encoding="utf-8").strip() == "Testing auto transcript."


def test_qwen_mlx_render_batch_and_endpoint_preserve_order(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    import api.app as voice_app

    clip = tmp_path / "matthew_reference.wav"
    txt = tmp_path / "matthew_reference.txt"
    sr = 24_000
    sf.write(str(clip), 0.1 * np.sin(np.linspace(0, 50, sr, dtype=np.float32)), sr)
    txt.write_text("Reference text.\n", encoding="utf-8")

    fake_mx = SimpleNamespace(
        float32="float32",
        array=lambda data, dtype=None: np.asarray(data, dtype=np.float32),
        eval=lambda *args: None,
        clear_cache=lambda: None,
    )
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=fake_mx))
    monkeypatch.setitem(sys.modules, "mlx.core", fake_mx)

    batch_calls: list[list[str]] = []

    class FakeBatchModel:
        sample_rate = 24_000

        def batch_generate(self, texts, **kwargs):
            batch_calls.append(list(texts))
            # Yield out-of-order to verify sequence_idx mapping.
            for idx in reversed(range(len(texts))):
                amp = 0.05 * (idx + 1)
                yield SimpleNamespace(
                    sequence_idx=idx,
                    audio=amp * np.ones(12000 + idx * 1200, dtype=np.float32),
                )

    voice = QwenMLXVoice(clip, model_id="fake/qwen")
    voice._model = FakeBatchModel()
    out = voice.render_batch(["First line.", "Second line.", "Third line."], reference=clip, max_batch_size=6)
    assert len(batch_calls) == 1
    assert len(out) == 3
    assert out[0].size < out[1].size < out[2].size

    monkeypatch.setenv("VOICE_DIR", str(tmp_path))
    monkeypatch.setattr(voice_app, "_voice", voice)
    monkeypatch.setattr(voice_app, "VOICE_API_KEY", None)
    client = TestClient(voice_app.app)
    resp = client.post("/synthesize/batch?format=wav", json={"texts": ["Alpha.", "Beta."], "voice": "matthew_reference"})
    assert resp.status_code == 200
    payload = resp.json()
    assert len(payload["items"]) == 2
    assert all(item["duration"] > 0 and item["audio_b64"] for item in payload["items"])


def test_parse_for_qwen_preserves_ellipsis_respects_pause_and_smooths_acronyms():
    from turbo_voice.qwen_mlx import _parse_for_qwen

    items = _parse_for_qwen("Wait... really? TSMC rose 3.5% today.")
    assert len(items) == 1
    assert isinstance(items[0], Say)
    assert "..." in items[0].text
    assert "TSMC" in items[0].text
    assert "T-S-M-C" not in items[0].text

    voice = QwenMLXVoice(model_id="fake/qwen")
    assert voice._prepare_span_text("cloud A P I bills and T-S-M-C") == "cloud API bills and TSMC"
    # Normal prose with single-letter words must never be glued together.
    assert voice._prepare_span_text("I saw a cat in the yard.") == "I saw a cat in the yard."

    paused = _parse_for_qwen("First thought. [[pause:0.6]] Second thought.")
    assert [type(x).__name__ for x in paused] == ["Say", "Pause", "Say"]
    assert paused[1].seconds == 0.6

    # Native Qwen restoration prevents choppy syllable splits and fixes Poilievre + API spacing.
    ca_items = _parse_for_qwen("Mark Carney and Pierre Poilievre visited Saskatchewan, Calgary, and Edmonton with C S I S, cloud A P I bills, and OpenAI.")
    assert len(ca_items) == 1
    assert "Saskatchewan" in ca_items[0].text and "Suh-skatch-uh-wun" not in ca_items[0].text
    assert "Calgary" in ca_items[0].text and "Edmonton" in ca_items[0].text
    assert "Carney" in ca_items[0].text and "See-sis" in ca_items[0].text
    assert "Pollyev" in ca_items[0].text and "Pwal-ee-ev" not in ca_items[0].text
    assert "cloud API bills" in ca_items[0].text
    assert "OpenAI" in ca_items[0].text and "Open A I" not in ca_items[0].text

    # Long paragraphs (>24 words) split cleanly into shorter ICL-safe spans.
    long_turn = (
        "Engineering teams say local models cut latency and keep sensitive code private across every project. "
        "Independent testers even found coding scores closing in on bigger frontier systems at much lower cost. "
        "Hardware makers are already marketing unified memory workstations built to run these quantized models around the clock."
    )
    split_items = _parse_for_qwen(long_turn)
    say_spans = [x for x in split_items if isinstance(x, Say)]
    assert len(say_spans) >= 3
    assert all(len(s.text.split()) <= 24 for s in say_spans)


def test_qwen_mlx_speaker_similarity_guard_retries_on_drift(tmp_path, monkeypatch):
    clip = tmp_path / "mina_reference.wav"
    txt = tmp_path / "mina_reference.txt"
    sr = 24_000
    sf.write(str(clip), 0.1 * np.sin(np.linspace(0, 80, sr, dtype=np.float32)), sr)
    txt.write_text("Mina reference recording.\n", encoding="utf-8")

    fake_mx = SimpleNamespace(
        float32="float32",
        array=lambda data, dtype=None: np.asarray(data, dtype=np.float32),
        eval=lambda *args: None,
        clear_cache=lambda: None,
    )
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=fake_mx))
    monkeypatch.setitem(sys.modules, "mlx.core", fake_mx)
    monkeypatch.setenv("QWEN_MIN_SPEAKER_SIM", "0.72")

    calls: list[dict] = []

    class FakeDriftModel:
        sample_rate = sr
        speaker_encoder = object()

        def extract_speaker_embedding(self, audio, sr=24000):
            arr = np.asarray(audio, dtype=np.float32)
            mean_abs = float(np.mean(np.abs(arr)))
            # Reference clip -> [1, 0]; first drifted gen (amp ~0.05) -> [0, 1] (sim=0.0); retry (amp ~0.20) -> [0.95, 0.31].
            if abs(mean_abs - 0.05) < 0.01:
                return np.array([[0.0, 1.0]], dtype=np.float32)
            if abs(mean_abs - 0.20) < 0.02:
                return np.array([[0.95, 0.31]], dtype=np.float32)
            return np.array([[1.0, 0.0]], dtype=np.float32)

        def generate(self, **kwargs):
            calls.append(kwargs)
            amp = 0.05 if len(calls) == 1 else 0.20
            yield SimpleNamespace(audio=amp * np.ones(sr, dtype=np.float32))

    voice = QwenMLXVoice(clip, model_id="fake/qwen")
    voice._model = FakeDriftModel()
    out = voice.say("Developers are skipping cloud API bills.", reference=clip, temperature=0.62, top_p=0.87)
    assert out.size > 0
    assert len(calls) == 2
    assert calls[1]["temperature"] < calls[0]["temperature"]
    assert calls[1]["top_p"] <= 0.80

