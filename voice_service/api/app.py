"""HTTP API for the v2 voice service.

Run from the project root::

    .venv/bin/uvicorn --app-dir . api.app:app --host 0.0.0.0 --port 8090

Endpoints::

    GET  /health        model, device and reference status
    GET  /voices        reference clips on disk, with durations
    POST /synthesize    {"text": "...", "voice": "her_reference"} -> audio/wav
                        ?format=mp3 -> audio/mpeg (for the shared daily clips)
    POST /news/sample   {"text": "...", "voice": "her_reference"} -> JSON + base64 audio

Every endpoint is a plain ``def`` so FastAPI runs it in its threadpool: the model
is CPU/GPU bound and must not block the event loop.
"""
from __future__ import annotations

import base64
import gc
import io
import logging
import os
import importlib.util
import platform
import re
import sys
import threading
from pathlib import Path

import soundfile as sf
try:
    import torch
except ImportError:  # pragma: no cover — MLX venv does not require PyTorch
    torch = None  # type: ignore[assignment]
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, Field

from turbo_voice import SAMPLE_RATE, TurboVoice, normalize_variant, pick_device, plain, tags, to_mp3

from .sample import SAMPLE_STORY

log = logging.getLogger(__name__)

app = FastAPI(title="Morning Brief v2 voice", version="2.0.0")

# Restrict CORS to authorized frontend origins. Configurable via VOICE_CORS_ORIGINS.
CORS_ORIGINS = [o.strip() for o in os.getenv("VOICE_CORS_ORIGINS", "").split(",") if o.strip()]
if not CORS_ORIGINS:
    CORS_ORIGINS = [
        "https://hark.vattitude.ca",
        "capacitor://localhost",
        "http://localhost:3000",
        "http://localhost:5173",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:5173",
    ]
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    # Let the browser read the timing/voice headers on an audio response.
    expose_headers=["X-Duration", "X-Voice", "X-Sample-Rate", "X-Format"],
)

CLIP_SUFFIXES = {".wav", ".mp3", ".m4a", ".aiff", ".aif", ".flac", ".ogg"}

_voice: object | None = None
_voice_lock = threading.Lock()

VOICE_API_KEY = os.getenv("VOICE_API_KEY")


def resolve_backend() -> str:
    """Resolve active TTS backend: ``'qwen3_mlx'`` or ``'chatterbox'``."""
    raw = os.getenv("VOICE_BACKEND", "auto").strip().lower()
    if raw in {"qwen3_mlx", "qwen3", "qwen", "mlx"}:
        return "qwen3_mlx"
    if raw in {"chatterbox", "turbo", "standard"}:
        return "chatterbox"
    is_apple_silicon = platform.system() == "Darwin" and platform.machine() == "arm64"
    if is_apple_silicon and importlib.util.find_spec("mlx_audio") is not None:
        return "qwen3_mlx"
    return "chatterbox"


def verify_api_key(authorization: str | None = Header(None, alias="Authorization")) -> None:
    """Optional bearer token check if VOICE_API_KEY is configured in the environment."""
    if not VOICE_API_KEY:
        return
    token = None
    if authorization and authorization.startswith("Bearer "):
        token = authorization[7:].strip()
    elif authorization:
        token = authorization.strip()
    if token != VOICE_API_KEY:
        raise HTTPException(status_code=401, detail="Unauthorized voice service access")


@app.on_event("startup")
def _on_startup() -> None:
    """Pre-warm the model in the background so the first inference doesn't block."""
    if os.getenv("PRELOAD_VOICE", "0").strip().lower() in ("1", "true", "yes"):
        log.info("PRELOAD_VOICE enabled: warming up TurboVoice in background thread...")
        threading.Thread(target=get_voice, daemon=True).start()


# ---------------------------------------------------------------------- setup
def voice_dir() -> Path:
    return Path(os.getenv("VOICE_DIR", "data/voices"))


def reference_path() -> Path | None:
    """The default voice: an explicit path, else ``data/voices/reference.wav`` if present."""
    configured = os.getenv("VOICE_REFERENCE")
    if configured:
        return Path(configured)
    default = voice_dir() / "reference.wav"
    return default if default.exists() else None


def clips() -> list[dict]:
    """Every reference clip on disk with its duration, so a caller can choose one."""
    directory = voice_dir()
    if not directory.is_dir():
        return []
    min_seconds = 3.0 if resolve_backend() == "qwen3_mlx" else 5.0
    found = []
    for path in sorted(directory.iterdir()):
        if path.suffix.lower() not in CLIP_SUFFIXES:
            continue
        try:
            info = sf.info(str(path))
        except Exception:  # noqa: BLE001 — an unreadable file is simply not offered
            continue
        usable = info.duration >= min_seconds if min_seconds == 3.0 else info.duration > min_seconds
        found.append({
            "name": path.stem,
            "file": path.name,
            "seconds": round(info.duration, 2),
            "usable": usable,
            "has_transcript": path.with_suffix(".txt").is_file(),
        })
    return found


def clip_path(name: str) -> Path:
    """Resolve a clip name inside ``VOICE_DIR``, refusing anything that escapes it."""
    directory = voice_dir().resolve()
    raw = Path(name)
    if raw.suffix == "":
        raw = raw.with_suffix(".wav")
    resolved = (directory / raw).resolve()
    if directory in resolved.parents and resolved.is_file():
        return resolved

    # Modular alias matching: resolve voice IDs even if caller uses short name or alternate suffix
    target_norm = Path(name).stem.lower().replace("_reference", "").replace("_american", "").replace("_male", "").replace("_female", "")
    for candidate in sorted(directory.iterdir()):
        if candidate.suffix.lower() in CLIP_SUFFIXES:
            cand_norm = candidate.stem.lower().replace("_reference", "").replace("_american", "").replace("_male", "").replace("_female", "")
            if target_norm and (target_norm == cand_norm or cand_norm.startswith(target_norm) or target_norm.startswith(cand_norm)):
                return candidate.resolve()

    raise HTTPException(status_code=400, detail=f"Unknown voice '{name}'")


def target_for(requested: str | None, style: str | None = None) -> Path:
    """The clip to clone: the one the caller named, else the default.

    With no ``reference.wav`` we fall back to the first usable clip, so the API can
    be tried before a voice has been chosen. When ``style`` is supplied, resolve
    ``<dir>/styles/<stem>_<style>.wav`` if present; otherwise fall back to the base clip.
    """
    if requested:
        base = clip_path(requested)
    else:
        default = reference_path()
        if default is None:
            first = next((c for c in clips() if c["usable"]), None)
            default = clip_path(first["file"]) if first else None
        if default is None or not default.exists():
            raise HTTPException(
                status_code=400,
                detail="No voice available. Add a clip to data/voices/, or pass one from /voices.",
            )
        base = default
    if style and re.fullmatch(r"[A-Za-z0-9_-]+", style.strip()):
        styled = (base.parent / "styles" / f"{base.stem}_{style.strip().lower()}.wav").resolve()
        if (base.parent / "styles").resolve() in styled.parents and styled.is_file():
            return styled
    return base


def get_voice():
    """The one loaded model. Loading is lazy so the API can report health first."""
    global _voice
    with _voice_lock:
        if _voice is None:
            backend = resolve_backend()
            if backend == "qwen3_mlx":
                from turbo_voice.qwen_mlx import QwenMLXVoice

                _voice = QwenMLXVoice(reference_path())
            else:
                _voice = TurboVoice(reference_path())
        return _voice


def wav_bytes(samples, rate: int = SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, samples, rate, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def _fail(exc: Exception) -> HTTPException:
    log.warning("Voice unavailable: %s", exc)
    return HTTPException(status_code=503, detail=str(exc))


def _cleanup_memory() -> None:
    """Release Python tensor references first, then sync and empty GPU/MLX allocator caches."""
    gc.collect()
    if resolve_backend() == "qwen3_mlx":
        mx = sys.modules.get("mlx.core")
        if mx is not None:
            try:
                if hasattr(mx, "clear_cache"):
                    mx.clear_cache()
                elif hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
                    mx.metal.clear_cache()
            except Exception:
                pass
    if torch is None:
        return
    try:
        if (
            hasattr(torch, "backends")
            and hasattr(torch.backends, "mps")
            and torch.backends.mps.is_available()
            and hasattr(torch, "mps")
        ):
            if hasattr(torch.mps, "synchronize"):
                torch.mps.synchronize()
            if hasattr(torch.mps, "empty_cache"):
                torch.mps.empty_cache()
        elif hasattr(torch, "cuda") and torch.cuda.is_available():
            if hasattr(torch.cuda, "synchronize"):
                torch.cuda.synchronize()
            if hasattr(torch.cuda, "empty_cache"):
                torch.cuda.empty_cache()
    except Exception:
        pass


# --------------------------------------------------------------------- models
class SynthRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=10000, description="Script text to synthesize (max 10,000 characters)")
    beat: float | None = Field(None, gt=0, le=5.0)
    voice: str | None = Field(None, description="Clip name from /voices; defaults to reference.wav")
    style: str | None = Field(None, max_length=32, description="Optional reference style variant (e.g. 'sober')")
    temperature: float | None = Field(None, gt=0.1, le=1.5, description="Sampling temperature for expressiveness (default 0.87)")
    top_p: float | None = Field(None, gt=0.1, le=1.0, description="Nucleus sampling top_p (default 0.98)")
    repetition_penalty: float | None = Field(None, ge=1.0, le=2.0)
    pace: float | None = Field(None, ge=0.75, le=1.25, description="Speech tempo factor: <1.0 is slower (default 0.94 slow-to-medium)")
    exaggeration: float | None = Field(None, ge=0.0, le=1.5, description="Emotion/character exaggeration weight (default 0.75)")
    cfg_weight: float | None = Field(None, ge=0.0, le=1.0, description="Non-Turbo CFG adherence weight (lower = slower/more relaxed cadence)")


class BatchSynthRequest(BaseModel):
    texts: list[str] = Field(..., min_length=1, max_length=16, description="List of scripts sharing one reference voice")
    voice: str | None = Field(None, description="Clip name from /voices; defaults to reference.wav")
    style: str | None = Field(None, max_length=32, description="Optional reference style variant (e.g. 'sober')")
    temperature: float | None = Field(None, gt=0.1, le=1.5)
    top_p: float | None = Field(None, gt=0.1, le=1.0)
    repetition_penalty: float | None = Field(None, ge=1.0, le=2.0)
    pace: float | None = Field(None, ge=0.75, le=1.25)


class SampleRequest(BaseModel):
    text: str | None = Field(None, max_length=2000, description="Sample text (max 2,000 characters)")
    beat: float | None = Field(None, gt=0, le=5.0)
    voice: str | None = Field(None, description="Clip name from /voices; defaults to reference.wav")
    style: str | None = Field(None, max_length=32, description="Optional reference style variant (e.g. 'sober')")
    temperature: float | None = Field(None, gt=0.1, le=1.5)
    top_p: float | None = Field(None, gt=0.1, le=1.0)
    pace: float | None = Field(None, ge=0.75, le=1.25)
    exaggeration: float | None = Field(None, ge=0.0, le=1.5)


# ------------------------------------------------------------------ endpoints
@app.get("/health")
def health() -> dict:
    ref = reference_path()
    backend = resolve_backend()
    model_id = (
        getattr(_voice, "model_id", None)
        or os.getenv("QWEN_TTS_MODEL", "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit")
        if backend == "qwen3_mlx"
        else f"chatterbox-{normalize_variant()}"
    )
    device = "mlx" if backend == "qwen3_mlx" else pick_device()
    return {
        "status": "ok" if ref else "no-default-voice",
        "backend": backend,
        "model": model_id,
        "device": device,
        "variant": _voice.variant if _voice is not None else ("qwen3-mlx" if backend == "qwen3_mlx" else normalize_variant()),
        "sample_rate": getattr(_voice, "sample_rate", SAMPLE_RATE),
        "loaded": _voice is not None,
        "default_voice": ref.name if ref else None,
        "clips": len(clips()),
    }


@app.get("/voices")
def voices() -> dict:
    ref = reference_path()
    return {"dir": str(voice_dir()), "default": ref.name if ref else None, "clips": clips()}


@app.post("/synthesize", dependencies=[Depends(verify_api_key)])
def synthesize(req: SynthRequest, format: str = Query("wav", pattern="^(wav|mp3)$")) -> Response:
    """Voice a script exactly as written, honouring pauses and tags.

    ``?format=mp3`` returns a compressed clip — the shared story pack stores MP3s so a
    whole day of audio stays small enough for the Supabase bucket.
    """
    try:
        voice = get_voice()
        kwargs: dict = {}
        for k in ("beat", "temperature", "top_p", "repetition_penalty", "pace", "exaggeration", "cfg_weight"):
            val = getattr(req, k, None)
            if val is not None:
                kwargs[k] = val
        target = target_for(req.voice, style=req.style)
        audio, _ = voice.render(req.text, reference=target, **kwargs)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 — report any other failure to the caller
        raise _fail(exc) from exc
    finally:
        _cleanup_memory()
    if audio.size == 0:
        raise HTTPException(status_code=400, detail="Nothing to say")
    if format == "mp3":
        try:
            body, media = to_mp3(audio, SAMPLE_RATE), "audio/mpeg"
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
    else:
        body, media = wav_bytes(audio), "audio/wav"
    return Response(
        content=body,
        media_type=media,
        headers={
            "X-Sample-Rate": str(SAMPLE_RATE),
            "X-Duration": f"{audio.size / SAMPLE_RATE:.2f}",
            "X-Voice": target.name,
            "X-Format": format,
        },
    )


@app.post("/synthesize/batch", dependencies=[Depends(verify_api_key)])
def synthesize_batch(req: BatchSynthRequest, format: str = Query("wav", pattern="^(wav|mp3)$")) -> dict:
    """Batch-synthesize multiple scripts for the same reference speaker in one forward pass when supported."""
    sr = SAMPLE_RATE
    try:
        voice = get_voice()
        sr = getattr(voice, "sample_rate", SAMPLE_RATE)
        kwargs: dict = {}
        for k in ("temperature", "top_p", "repetition_penalty", "pace"):
            val = getattr(req, k, None)
            if val is not None:
                kwargs[k] = val
        target = target_for(req.voice, style=req.style)
        if hasattr(voice, "render_batch"):
            clips_audio = voice.render_batch(req.texts, reference=target, **kwargs)
        else:
            clips_audio = [voice.render(t, reference=target, **kwargs)[0] for t in req.texts]
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _fail(exc) from exc
    finally:
        _cleanup_memory()

    items: list[dict] = []
    for audio in clips_audio:
        if audio.size == 0:
            items.append({"duration": 0.0, "audio_b64": ""})
            continue
        if format == "mp3":
            try:
                body = to_mp3(audio, sr)
            except RuntimeError as exc:
                raise HTTPException(status_code=503, detail=str(exc)) from exc
        else:
            body = wav_bytes(audio, rate=sr)
        items.append({
            "duration": round(audio.size / sr, 3),
            "audio_b64": base64.b64encode(body).decode(),
        })
    return {"voice": target.name, "sample_rate": sr, "format": format, "items": items}


@app.post("/news/sample", dependencies=[Depends(verify_api_key)])
def news_sample(req: SampleRequest) -> dict:
    """Build a sample bulletin and return it with timings, for the PWA demo."""
    text = req.text or SAMPLE_STORY
    try:
        voice = get_voice()
        kwargs = {}
        for k in ("beat", "temperature", "top_p", "pace", "exaggeration"):
            val = getattr(req, k, None)
            if val is not None:
                kwargs[k] = val
        target = target_for(req.voice, style=req.style)
        audio, marks = voice.render(text, reference=target, **kwargs)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise _fail(exc) from exc
    finally:
        _cleanup_memory()

    warnings = [f"Unknown tag [{t}] will be read aloud" for t in tags(text)]
    return {
        "voice": target.name,
        "sample_rate": SAMPLE_RATE,
        "duration": round(audio.size / SAMPLE_RATE, 2),
        "spans": len(marks),
        "marks": [{"text": t, "start": s, "end": e} for t, s, e in marks],
        "text": plain(text),
        "warnings": warnings,
        "audio_b64": base64.b64encode(wav_bytes(audio)).decode(),
    }


def main() -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    uvicorn.run(app, host=os.getenv("HOST", "0.0.0.0"), port=int(os.getenv("PORT", "8090")))


if __name__ == "__main__":
    main()
