"""Studio cleanup, optimal-window slicing, Whisper transcription, and preview for custom voices.

Example:
    voice_service/.venv-mlx/bin/python voice_service/scripts/prepare_voice.py \
        --id matthew_reference --input ~/Downloads/my_voice.m4a --force --preview
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

import numpy as np
import soundfile as sf

VOICE_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(VOICE_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(VOICE_SERVICE_ROOT))

SAMPLE_RATE = 24_000
FILTER_CLEAN = (
    "highpass=f=85,"
    "afftdn=nf=-25:tn=1,"
    "adeclick,"
    "equalizer=f=240:t=q:w=1.2:g=-1.5,"
    "equalizer=f=3200:t=q:w=1.0:g=1.5,"
    "acompressor=threshold=-20dB:ratio=2.4:attack=8:release=110:makeup=2,"
    "silenceremove=start_periods=1:start_silence=0.10:start_threshold=-42dB:"
    "stop_periods=-1:stop_silence=0.15:stop_threshold=-42dB"
)
LOUDNORM_TARGET = "I=-16:TP=-1.5:LRA=7"


def _run(cmd: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, check=True, capture_output=True, text=True)


def _extract_json_block(stderr: str) -> dict:
    start = stderr.rfind("{")
    end = stderr.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return {}
    try:
        return json.loads(stderr[start : end + 1])
    except json.JSONDecodeError:
        return {}


def tighten_pauses(
    samples: np.ndarray,
    sr: int,
    *,
    max_pause_s: float = 0.26,
    keep_pause_s: float = 0.20,
    threshold: float = 0.012,
) -> np.ndarray:
    """Shorten overly long interior silent gaps using a 15ms raised-cosine crossfade."""
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0 or max_pause_s <= 0 or keep_pause_s >= max_pause_s:
        return arr

    frame = max(1, int(0.02 * sr))
    n_frames = arr.size // frame
    if n_frames < 4:
        return arr

    rms = np.sqrt(np.mean(arr[: n_frames * frame].reshape(n_frames, frame) ** 2, axis=1))
    noise_floor = float(np.percentile(rms, 15)) + 1e-6
    silence_thresh = max(noise_floor * 2.2, threshold)
    is_quiet = rms < silence_thresh

    active = np.flatnonzero(~is_quiet)
    if active.size < 2:
        return arr
    first_active = int(active[0])
    last_active = int(active[-1])

    max_frames = max(1, int(round(max_pause_s / 0.02)))
    half_keep = max(1, int(round((keep_pause_s / 2.0) * sr)))
    xfade = max(1, min(int(0.015 * sr), half_keep))

    # Build regions of (start_sample, end_sample) to keep across interior pauses.
    cuts: list[tuple[int, int]] = []
    i = first_active
    while i <= last_active:
        if is_quiet[i]:
            j = i
            while j <= last_active and is_quiet[j]:
                j += 1
            if (j - i) > max_frames:
                gap_start = i * frame
                gap_end = min(arr.size, j * frame)
                if (gap_end - gap_start) > 2 * half_keep:
                    cuts.append((gap_start + half_keep, gap_end - half_keep))
            i = j
        else:
            i += 1

    if not cuts:
        return arr

    chunks: list[np.ndarray] = []
    cursor = 0
    for cut_start, cut_end in cuts:
        seg = arr[cursor:cut_start]
        if seg.size:
            chunks.append(seg)
        cursor = cut_end
    tail = arr[cursor:]
    if tail.size:
        chunks.append(tail)

    if len(chunks) == 1:
        return chunks[0]

    # Join adjacent segments with a 15ms raised-cosine crossfade across natural room tone.
    out = chunks[0].copy()
    for nxt in chunks[1:]:
        n = min(xfade, out.size, nxt.size)
        if n > 1:
            t = np.linspace(0.0, np.pi, n, dtype=np.float32)
            fade_out = 0.5 * (1.0 + np.cos(t))
            fade_in = 0.5 * (1.0 - np.cos(t))
            blended = out[-n:] * fade_out + nxt[:n] * fade_in
            out = np.concatenate([out[:-n], blended, nxt[n:]])
        else:
            out = np.concatenate([out, nxt])
    return out.astype(np.float32)


def clean_and_normalize(
    source: Path,
    dest: Path,
    *,
    sr: int = SAMPLE_RATE,
    start_s: float | None = None,
    end_s: float | None = None,
    max_pause_s: float = 0.0,
) -> dict:
    """Apply broadcast denoising, de-click, EQ, compression, trim, pause tightening, and 2-pass loudnorm."""
    with tempfile.TemporaryDirectory() as tmp:
        stage1 = Path(tmp) / "stage1.wav"
        cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
        if start_s is not None and start_s > 0:
            cmd += ["-ss", f"{start_s:.3f}"]
        if end_s is not None and end_s > 0:
            cmd += ["-to", f"{end_s:.3f}"]
        cmd += [
            "-i", str(source),
            "-af", FILTER_CLEAN,
            "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", str(stage1),
        ]
        _run(cmd)

        norm_input = stage1
        if max_pause_s > 0:
            samples, in_sr = sf.read(str(stage1), dtype="float32", always_2d=False)
            keep_s = min(0.20, round(max_pause_s * 0.78, 3))
            tightened = tighten_pauses(
                np.asarray(samples, dtype=np.float32),
                int(in_sr),
                max_pause_s=max_pause_s,
                keep_pause_s=keep_s,
            )
            norm_input = Path(tmp) / "tightened.wav"
            sf.write(str(norm_input), tightened, int(in_sr), subtype="PCM_16")

        probe = subprocess.run([
            "ffmpeg", "-hide_banner", "-i", str(norm_input),
            "-af", f"loudnorm={LOUDNORM_TARGET}:print_format=json",
            "-f", "null", "-",
        ], capture_output=True, text=True, check=False)
        stats = _extract_json_block(probe.stderr or "")

        if {"input_i", "input_tp", "input_lra", "input_thresh", "target_offset"} <= stats.keys():
            ln = (
                f"loudnorm={LOUDNORM_TARGET}"
                f":measured_I={stats['input_i']}"
                f":measured_TP={stats['input_tp']}"
                f":measured_LRA={stats['input_lra']}"
                f":measured_thresh={stats['input_thresh']}"
                f":offset={stats['target_offset']}:linear=true"
            )
        else:
            ln = f"loudnorm={LOUDNORM_TARGET}"

        _run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-i", str(norm_input),
            "-af", ln,
            "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", str(dest),
        ])
    return stats


def select_best_window(
    samples: np.ndarray,
    sr: int,
    *,
    target_seconds: float = 12.0,
    max_seconds: float = 18.0,
) -> tuple[np.ndarray, float, float]:
    """Select the cleanest contiguous speech window aligned to quiet pause boundaries."""
    total_sec = samples.size / sr
    if total_sec <= max_seconds or samples.size == 0:
        return samples, 0.0, total_sec

    frame = max(1, int(0.05 * sr))
    n_frames = samples.size // frame
    trimmed = samples[: n_frames * frame].reshape(n_frames, frame)
    rms = np.sqrt(np.mean(trimmed**2, axis=1))
    noise_floor = float(np.percentile(rms, 15)) + 1e-6
    speech_mask = rms > max(noise_floor * 2.5, 0.012)
    clip_mask = np.max(np.abs(trimmed), axis=1) >= 0.985

    win_frames = max(1, int(round(target_seconds / 0.05)))
    step_frames = max(1, int(round(0.5 / 0.05)))
    best_score = -1e9
    best_range = (0, min(n_frames, win_frames))

    for start in range(0, max(1, n_frames - win_frames + 1), step_frames):
        end = min(n_frames, start + win_frames)
        seg_rms = rms[start:end]
        speech_ratio = float(np.mean(speech_mask[start:end]))
        clip_ratio = float(np.mean(clip_mask[start:end]))
        snr_est = float(np.log10((np.percentile(seg_rms, 85) + 1e-6) / noise_floor))
        # Prefer active speech (0.55-0.88), quiet boundaries, high SNR, and zero clipping.
        density_score = 1.0 - abs(speech_ratio - 0.72) * 1.6
        boundary_bonus = 0.25 * (1.0 - float(speech_mask[start])) + 0.25 * (1.0 - float(speech_mask[end - 1]))
        score = density_score + 0.45 * snr_est + boundary_bonus - 5.0 * clip_ratio
        if score > best_score:
            best_score = score
            best_range = (start, end)

    s_idx = best_range[0] * frame
    e_idx = min(samples.size, best_range[1] * frame)
    # Snap start/end slightly outward/inward to local quietest 50ms frame within 0.6s.
    pad = int(0.6 * sr)
    win_start = max(0, s_idx - pad)
    win_end = min(samples.size, e_idx + pad)
    s_search = samples[win_start : min(samples.size, s_idx + pad)]
    if s_search.size >= frame:
        sf_n = s_search.size // frame
        sf_rms = np.sqrt(np.mean(s_search[: sf_n * frame].reshape(sf_n, frame) ** 2, axis=1))
        s_idx = win_start + int(np.argmin(sf_rms)) * frame
    e_search_start = max(s_idx + int(3.5 * sr), e_idx - pad)
    e_search = samples[e_search_start:win_end]
    if e_search.size >= frame:
        ef_n = e_search.size // frame
        ef_rms = np.sqrt(np.mean(e_search[: ef_n * frame].reshape(ef_n, frame) ** 2, axis=1))
        e_idx = e_search_start + (int(np.argmin(ef_rms)) + 1) * frame
    e_idx = min(e_idx, s_idx + int(max_seconds * sr), samples.size)
    return samples[s_idx:e_idx], round(s_idx / sr, 2), round(e_idx / sr, 2)


def measure_diagnostics(path: Path) -> dict:
    samples, sr = sf.read(str(path), dtype="float32", always_2d=False)
    arr = np.asarray(samples, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    duration = arr.size / sr if sr else 0.0
    silence_ratio = float(np.mean(np.abs(arr) < 0.008)) if arr.size else 1.0
    clipped_samples = int(np.sum(np.abs(arr) >= 0.99))
    probe = subprocess.run([
        "ffmpeg", "-hide_banner", "-i", str(path),
        "-af", f"loudnorm={LOUDNORM_TARGET}:print_format=json",
        "-f", "null", "-",
    ], capture_output=True, text=True, check=False)
    ln = _extract_json_block(probe.stderr or "")
    return {
        "duration_s": round(duration, 2),
        "sample_rate": sr,
        "silence_ratio": round(silence_ratio, 3),
        "clipped_samples": clipped_samples,
        "lufs": ln.get("input_i", "n/a"),
        "true_peak_db": ln.get("input_tp", "n/a"),
        "lra": ln.get("input_lra", "n/a"),
    }


def backup_existing(target_dir: Path, voice_id: str) -> list[Path]:
    backup_dir = target_dir / "backups"
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    backed_up: list[Path] = []
    for ext in (".wav", ".txt"):
        existing = target_dir / f"{voice_id}{ext}"
        if existing.is_file():
            backup_dir.mkdir(parents=True, exist_ok=True)
            dst = backup_dir / f"{voice_id}-{ts}{ext}"
            shutil.copy2(existing, dst)
            backed_up.append(dst)
    for sidecar in sorted(target_dir.glob(f"{voice_id}.*.conds.pt")):
        if sidecar.is_file():
            backup_dir.mkdir(parents=True, exist_ok=True)
            dst = backup_dir / f"{sidecar.stem}-{ts}{sidecar.suffix}"
            shutil.copy2(sidecar, dst)
            backed_up.append(dst)
    return backed_up


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--id", required=True, help="Voice id (e.g. matthew_reference or kelly_reference)")
    ap.add_argument("--input", required=True, help="Path to raw recording (m4a, wav, mp3, ogg, etc.)")
    ap.add_argument("--dir", default=str(VOICE_SERVICE_ROOT / "data" / "voices"), help="Voice output directory")
    ap.add_argument("--transcript", default="", help="Optional exact transcript override (skips mlx-whisper)")
    ap.add_argument("--start", type=float, default=None, help="Optional trim start time in seconds")
    ap.add_argument("--end", type=float, default=None, help="Optional trim end time in seconds")
    ap.add_argument("--max-pause", type=float, default=0.26, help="Tighten interior pauses longer than this (0 disables)")
    ap.add_argument("--target-seconds", type=float, default=12.0, help="Ideal clone window length")
    ap.add_argument("--max-seconds", type=float, default=18.0, help="Max reference clip duration before windowing")
    ap.add_argument("--force", action="store_true", help="Backup and replace an existing voice clip")
    ap.add_argument("--preview", action="store_true", help="Generate a Qwen3-TTS audition clip after enrollment")
    args = ap.parse_args()

    if not shutil.which("ffmpeg"):
        print("✗ ffmpeg is required on PATH")
        return 1
    if not re.fullmatch(r"[A-Za-z0-9_-]+", args.id):
        print(f"✗ Invalid voice id '{args.id}'")
        return 1
    src = Path(args.input).expanduser().resolve()
    if not src.is_file():
        print(f"✗ Recording not found: {src}")
        return 1

    out_dir = Path(args.dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    dest_wav = out_dir / f"{args.id}.wav"
    dest_txt = out_dir / f"{args.id}.txt"
    if dest_wav.exists() and not args.force:
        print(f"✗ {dest_wav} already exists. Pass --force to back it up and replace it.")
        return 1

    backed_up = backup_existing(out_dir, args.id) if dest_wav.exists() else []
    for path in backed_up:
        print(f"• Backed up {path.name} -> {path}")

    with tempfile.TemporaryDirectory() as tmp:
        cleaned = Path(tmp) / "cleaned.wav"
        print("→ Cleaning noise, clicks, compression, silence, and loudness (-16 LUFS)...")
        clean_and_normalize(
            src,
            cleaned,
            sr=SAMPLE_RATE,
            start_s=args.start,
            end_s=args.end,
            max_pause_s=max(0.0, float(args.max_pause)),
        )
        samples, sr = sf.read(str(cleaned), dtype="float32", always_2d=False)
        selected, start_s, end_s = select_best_window(
            np.asarray(samples, dtype=np.float32),
            sr,
            target_seconds=args.target_seconds,
            max_seconds=args.max_seconds,
        )
        dur = selected.size / sr
        if dur < 3.0:
            print(f"✗ Cleaned speech is only {dur:.1f}s (minimum 3.0s, ideal 10-15s).")
            return 1
        if selected.size < samples.size:
            print(f"→ Selected cleanest speech window: {start_s:.2f}s–{end_s:.2f}s ({dur:.2f}s)")
        sf.write(str(dest_wav), selected, sr, subtype="PCM_16")

    if args.transcript.strip():
        transcript = " ".join(args.transcript.split())
        dest_txt.write_text(transcript + "\n", encoding="utf-8")
    else:
        from turbo_voice.qwen_mlx import transcribe_reference

        print("→ Transcribing cleaned reference clip with mlx-whisper...")
        transcript = transcribe_reference(dest_wav)

    diag = measure_diagnostics(dest_wav)
    print(f"\n✓ Saved {dest_wav}")
    print(f"  Duration:        {diag['duration_s']}s ({diag['sample_rate']} Hz mono)")
    print(f"  Loudness:        {diag['lufs']} LUFS  (True Peak: {diag['true_peak_db']} dBTP, LRA: {diag['lra']})")
    print(f"  Silence ratio:   {diag['silence_ratio']:.1%}")
    print(f"  Clipped samples: {diag['clipped_samples']}")
    print(f"  Transcript:      {transcript!r} ({dest_txt.name})")

    if args.preview:
        from turbo_voice.qwen_mlx import QwenMLXVoice

        preview_dir = VOICE_SERVICE_ROOT / "out"
        preview_dir.mkdir(parents=True, exist_ok=True)
        preview_path = preview_dir / f"preview_{args.id}.wav"
        sample_line = (
            "Welcome back to Hark Daily. Markets opened steady this hour as investors digest fresh inflation data "
            "and new breakthroughs in artificial intelligence."
        )
        print(f"\n→ Generating Qwen3-TTS audition preview -> {preview_path}")
        voice = QwenMLXVoice(dest_wav)
        audio, _ = voice.render(sample_line, reference=dest_wav)
        sf.write(str(preview_path), audio, voice.sample_rate, subtype="PCM_16")
        print(f"✓ Preview ready: {preview_path} ({audio.size / voice.sample_rate:.2f}s)")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
