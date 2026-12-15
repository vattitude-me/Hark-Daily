"""Unit tests for MPS memory cleanup ordering inside TurboVoice.render()."""
from __future__ import annotations

import sys
from types import SimpleNamespace

import numpy as np

from turbo_voice.engine import TurboVoice


def test_render_mps_cleanup_order(tmp_path, monkeypatch):
    clip = tmp_path / "matthew_reference.wav"
    clip.write_bytes(b"WAV")

    calls: list[str] = []
    fake_torch = SimpleNamespace(
        mps=SimpleNamespace(
            synchronize=lambda: calls.append("mps.synchronize"),
            empty_cache=lambda: calls.append("mps.empty_cache"),
        )
    )

    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setattr("turbo_voice.engine.gc.collect", lambda: calls.append("gc.collect") or 0)

    voice = TurboVoice(clip, device="mps", variant="standard", cache_conds=False)
    monkeypatch.setattr(voice, "say", lambda *args, **kwargs: np.zeros(240, dtype=np.float32))

    audio, marks = voice.render("Hello world.", reference=clip)
    assert isinstance(audio, np.ndarray)
    assert len(marks) == 1
    assert calls == ["gc.collect", "mps.synchronize", "mps.empty_cache"]
