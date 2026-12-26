"""Unit tests for studio voice cleanup & window selection helpers."""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import soundfile as sf

VOICE_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(VOICE_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(VOICE_SERVICE_ROOT))

from scripts import prepare_voice


def test_select_best_window_prefers_clean_active_speech_over_silence():
    sr = 24_000
    t = np.arange(sr * 12, dtype=np.float32) / sr
    quiet = np.zeros(sr * 12, dtype=np.float32)
    # Place clean speech-like tone bursts in the middle 12s section.
    envelope = (np.sin(2 * np.pi * 2.5 * t) > -0.2).astype(np.float32)
    speech = 0.15 * envelope * np.sin(2 * np.pi * 180.0 * t)
    full = np.concatenate([quiet, speech, quiet])  # 36s total

    selected, start_s, end_s = prepare_voice.select_best_window(full, sr, target_seconds=12.0, max_seconds=18.0)
    assert 8.0 <= selected.size / sr <= 18.0
    assert 10.0 <= start_s <= 13.5
    assert 22.5 <= end_s <= 26.0


def test_clean_and_normalize_produces_24k_mono_pcm16(tmp_path):
    sr = 48_000
    t = np.arange(sr * 6, dtype=np.float32) / sr
    raw = 0.08 * np.sin(2 * np.pi * 220.0 * t)
    stereo = np.stack([raw, raw], axis=1)
    src = tmp_path / "raw.wav"
    dst = tmp_path / "clean.wav"
    sf.write(str(src), stereo, sr)

    prepare_voice.clean_and_normalize(src, dst, sr=24_000)
    info = sf.info(str(dst))
    assert info.samplerate == 24_000
    assert info.channels == 1
    assert info.duration >= 4.0


def test_backup_existing_preserves_wav_and_txt(tmp_path):
    wav = tmp_path / "matthew_reference.wav"
    txt = tmp_path / "matthew_reference.txt"
    conds = tmp_path / "matthew_reference.turbo-v1.conds.pt"
    wav.write_bytes(b"OLDWAV")
    txt.write_text("old text\n", encoding="utf-8")
    conds.write_bytes(b"OLDCONDS")

    backed = prepare_voice.backup_existing(tmp_path, "matthew_reference")
    assert len(backed) == 3
    assert all(p.parent.name == "backups" and p.is_file() for p in backed)


def test_tighten_pauses_shortens_long_gaps_without_cutting_speech():
    sr = 24_000
    t = np.arange(sr, dtype=np.float32) / sr
    burst = 0.2 * np.sin(2 * np.pi * 200.0 * t)
    long_gap = np.zeros(int(0.9 * sr), dtype=np.float32)
    full = np.concatenate([burst, long_gap, burst])  # 2.9s total

    tightened = prepare_voice.tighten_pauses(full, sr, max_pause_s=0.26, keep_pause_s=0.20)
    dur = tightened.size / sr
    assert 2.1 <= dur <= 2.35
    # Verify both speech bursts remain active at the start and end.
    assert float(np.sqrt(np.mean(tightened[: int(0.8 * sr)] ** 2))) > 0.1
    assert float(np.sqrt(np.mean(tightened[-int(0.8 * sr) :] ** 2))) > 0.1
