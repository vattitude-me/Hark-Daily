"""Generate warm, copyright-free studio audio stings into web/audio/."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.audio import generate_studio_stings  # noqa: E402


def main() -> int:
    out_dir = ROOT / "web" / "audio"
    written = generate_studio_stings(out_dir)
    for name, (path, dur) in written.items():
        print(f"✓ {name}: {path.relative_to(ROOT)} ({dur:.2f}s, {path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
