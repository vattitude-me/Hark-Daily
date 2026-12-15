"""Unit tests for voice_service.api.app._cleanup_memory()."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

VOICE_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(VOICE_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(VOICE_SERVICE_ROOT))

try:
    import api.app as voice_app
except ImportError:
    voice_app = None


@unittest.skipUnless(voice_app is not None, "requires voice_service/.venv dependencies")
class TestApiCleanupMemory(unittest.TestCase):
    def test_cleanup_memory_mps_order(self):
        calls: list[str] = []
        fake_torch = SimpleNamespace(
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True)),
            mps=SimpleNamespace(
                synchronize=lambda: calls.append("mps.synchronize"),
                empty_cache=lambda: calls.append("mps.empty_cache"),
            ),
            cuda=SimpleNamespace(is_available=lambda: False),
        )

        with patch.object(voice_app.gc, "collect", side_effect=lambda: calls.append("gc.collect") or 0), patch.object(
            voice_app, "torch", fake_torch
        ):
            voice_app._cleanup_memory()

        self.assertEqual(calls, ["gc.collect", "mps.synchronize", "mps.empty_cache"])

    def test_cleanup_memory_skips_mps_when_unavailable(self):
        calls: list[str] = []

        def _unexpected():
            raise AssertionError("mps cleanup should not run when MPS is unavailable")

        fake_torch = SimpleNamespace(
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: False)),
            mps=SimpleNamespace(synchronize=_unexpected, empty_cache=_unexpected),
            cuda=SimpleNamespace(is_available=lambda: False),
        )

        with patch.object(voice_app.gc, "collect", side_effect=lambda: calls.append("gc.collect") or 0), patch.object(
            voice_app, "torch", fake_torch
        ):
            voice_app._cleanup_memory()

        self.assertEqual(calls, ["gc.collect"])


if __name__ == "__main__":
    unittest.main()
