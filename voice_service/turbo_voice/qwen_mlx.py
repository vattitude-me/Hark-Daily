"""Qwen3-TTS zero-shot voice cloning backend running natively on Apple Silicon via MLX."""
from __future__ import annotations

import gc
import logging
import os
import re
import threading
from pathlib import Path

import numpy as np
import soundfile as sf

from .engine import SAMPLE_RATE, _adjust_pace
from .numbers import spell_numbers
from .text import (
    DEFAULT_BEAT,
    MAX_PAUSE,
    TAGS,
    Pause,
    Say,
    _MARK,
    _PARAGRAPH,
    _PAUSE,
    _SPACE,
    sanitize_profanity,
    split_sentences_safely,
    voice_phonetic_normalize,
)

log = logging.getLogger(__name__)

DEFAULT_QWEN_MODEL = "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit"
DEFAULT_WHISPER_MODEL = "mlx-community/whisper-small-mlx"
INTER_CHUNK_PAUSE = 0.14
QWEN_DEFAULT_TEMP = 0.58
QWEN_DEFAULT_TOP_P = 0.85
QWEN_DEFAULT_TOP_K = 35
QWEN_DEFAULT_RP = 1.35
QWEN_MIN_SPEAKER_SIM = float(os.getenv("QWEN_MIN_SPEAKER_SIM", "0.72"))

_PARALINGUISTIC_TAG_RE = re.compile(
    r"\s*\[(?:" + "|".join(sorted(TAGS)) + r")\]\s*",
    re.IGNORECASE,
)
_HYPHEN_ACRONYM_RE = re.compile(r"\b(?:[A-Z]-){2,}[A-Z]\b")

_QWEN_JOIN_ACRONYMS: tuple[str, ...] = (
    "APIs", "API", "GPUs", "GPU", "CPUs", "CPU", "AWS",
    "CEO's", "CEOs", "CEO", "CFO", "CTO", "COO",
    "IPO's", "IPOs", "IPO", "TSMC", "NYSE",
    "RCMP", "CRTC", "TSX", "CMHC", "NDP",
    "BCCI", "IPL", "BJP", "RBI", "UPI", "DRDO", "WPL", "ODI",
    "FOMC", "SEC", "FTC", "FDA", "FAA", "FCC", "DOJ", "NIH", "CDC",
    "IMF", "WTO", "ECB", "USMCA", "UN", "EU", "UK",
    "ASML", "AMD", "TPUs", "TPU", "LLMs", "LLM", "AGI",
    "EVs", "EV", "ETFs", "ETF", "GDP", "CPI", "PCE",
    "BYD", "LVMH", "NHL", "NBA", "NFL", "MLB", "UFC", "ESPN",
)


def _join_acronym_pattern(token: str) -> re.Pattern[str]:
    if token.endswith("'s"):
        base = token[:-2]
        return re.compile(r"\b" + r"\s+".join(re.escape(ch) for ch in base) + r"'s\b")
    if token.endswith("s") and len(token) >= 3 and token[:-1].isupper():
        base = token[:-1]
        return re.compile(r"\b" + r"\s+".join(re.escape(ch) for ch in base[:-1]) + r"\s+" + re.escape(base[-1]) + r"s\b")
    return re.compile(r"\b" + r"\s+".join(re.escape(ch) for ch in token) + r"\b")


# Restore words Qwen3-TTS pronounces naturally without Chatterbox hyphen hacks,
# fix Pierre Poilievre, and rejoin spaced single-letter initialisms into native acronyms.
_QWEN_PRONUNCIATION_FIXUPS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bSuh-skatch-uh-wun\b"), "Saskatchewan"),
    (re.compile(r"\bCal-gree\b"), "Calgary"),
    (re.compile(r"\bEd-mun-tun\b"), "Edmonton"),
    (re.compile(r"\bCar-nee's\b"), "Carney's"),
    (re.compile(r"\bCar-nee\b"), "Carney"),
    (re.compile(r"\bPwal-ee-ev's\b"), "Pollyev's"),
    (re.compile(r"\bPwal-ee-ev\b"), "Pollyev"),
    (re.compile(r"\bOpen\s+A\s+I\b"), "OpenAI"),
    (re.compile(r"\bChat\s+G\s+P\s+T\b"), "ChatGPT"),
    (re.compile(r"\bX\s+A\s+I\b"), "xAI"),
    (re.compile(r"\bC\s+S\s+I\s+S\b"), "See-sis"),
    (re.compile(r"\bN\s+A\s+T\s+O\b"), "NATO"),
    (re.compile(r"\bI\s+S\s+R\s+O\b"), "ISRO"),
    (re.compile(r"\bS\s+E\s+B\s+I\b"), "SEBI"),
    (re.compile(r"\bO\s+P\s+E\s+C\b"), "OPEC"),
    (re.compile(r"\bF\s+I\s+F\s+A\b"), "FIFA"),
    *((_join_acronym_pattern(tok), tok) for tok in _QWEN_JOIN_ACRONYMS),
)


def _clear_mlx_cache() -> None:
    """Free unused MLX Metal buffer caches so unified memory stays flat across long runs."""
    try:
        import mlx.core as mx

        if hasattr(mx, "clear_cache"):
            mx.clear_cache()
        elif hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
            mx.metal.clear_cache()
    except Exception:
        pass


def _resample_linear(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32, copy=False)
    n_out = max(1, int(round(samples.size * dst_sr / src_sr)))
    x_old = np.linspace(0.0, 1.0, samples.size, endpoint=False)
    x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
    return np.interp(x_new, x_old, samples).astype(np.float32)


def _load_mono_audio(path: Path, target_sr: int = SAMPLE_RATE) -> np.ndarray:
    data, sr = sf.read(str(path), dtype="float32", always_2d=False)
    arr = np.asarray(data, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    return _resample_linear(arr, int(sr), int(target_sr))


def transcribe_reference(audio_path: Path, *, whisper_model: str | None = None) -> str:
    """Transcribe a reference clip once via local mlx-whisper and save ``<clip>.txt``."""
    model_id = whisper_model or os.getenv("WHISPER_MLX_MODEL", DEFAULT_WHISPER_MODEL)
    import mlx_whisper

    log.info("Transcribing reference clip %s with %s", audio_path.name, model_id)
    result = mlx_whisper.transcribe(str(audio_path), path_or_hf_repo=model_id)
    text = " ".join(str(result.get("text") or "").split())
    if not text:
        raise ValueError(f"mlx-whisper produced an empty transcript for {audio_path.name}")
    sidecar = audio_path.with_suffix(".txt")
    tmp = sidecar.with_suffix(".txt.tmp")
    tmp.write_text(text + "\n", encoding="utf-8")
    tmp.replace(sidecar)
    _clear_mlx_cache()
    return text


def _clean_qwen_segment(samples: np.ndarray, sr: int = SAMPLE_RATE) -> np.ndarray:
    """Trim dead air, gently match RMS without tanh saturation, and apply 10ms Hann fade."""
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        return arr
    loud = np.flatnonzero(np.abs(arr) > 0.002)
    if loud.size > 0:
        start = max(int(loud[0]) - int(0.025 * sr), 0)
        end = min(int(loud[-1]) + int(0.095 * sr), arr.size)
        arr = arr[start:end]
    rms = float(np.sqrt(np.mean(arr**2))) if arr.size else 0.0
    if rms > 1e-4:
        arr = arr * (0.085 / rms)
    # Soft knee peak protection ONLY above 0.90 (preserves natural vocal transparency).
    knee = 0.90
    headroom = 0.08
    abs_arr = np.abs(arr)
    over = abs_arr > knee
    if np.any(over):
        excess = (abs_arr[over] - knee) / headroom
        arr = arr.copy()
        arr[over] = np.sign(arr[over]) * (knee + headroom * np.tanh(excess))
    n = min(int(sr * 0.010), arr.size // 2)
    if n > 1:
        ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, n, dtype=np.float32)))
        arr = arr.copy()
        arr[:n] *= ramp
        arr[-n:] *= ramp[::-1]
    return arr.astype(np.float32)


def _parse_for_qwen(script: str, *, beat: float = DEFAULT_BEAT, max_words: int = 24) -> list[Say | Pause]:
    """Qwen-native parser preserving natural punctuation while keeping spans inside ICL length."""
    text = (script or "").strip()
    if not text:
        return []
    text = sanitize_profanity(text)
    text = voice_phonetic_normalize(text)
    text = _HYPHEN_ACRONYM_RE.sub(lambda m: m.group(0).replace("-", " "), text)
    for pat, repl in _QWEN_PRONUNCIATION_FIXUPS:
        text = pat.sub(repl, text)
    text = _PARALINGUISTIC_TAG_RE.sub(" ", text)
    # Keep inline ellipses inside the same span so Qwen renders an organic beat itself.
    text = text.replace("…", "...")
    text = _PARAGRAPH.sub(f"{_MARK}p:{beat}{_MARK}", text)
    text = _PAUSE.sub(lambda m: f"{_MARK}p:{m.group(1)}{_MARK}", text)

    out: list[Say | Pause] = []
    for part in text.split(_MARK):
        part = _SPACE.sub(" ", part).strip()
        if not part:
            continue
        if part.startswith("p:"):
            seconds = min(float(part[2:]), MAX_PAUSE)
            if seconds <= 0:
                continue
            if out and isinstance(out[-1], Pause):
                out[-1] = Pause(round(out[-1].seconds + seconds, 3))
            else:
                out.append(Pause(seconds))
        else:
            chunks = split_sentences_safely(part, max_words=max_words)
            for idx, chunk in enumerate(chunks):
                out.append(Say(spell_numbers(chunk)))
                if idx < len(chunks) - 1:
                    out.append(Pause(INTER_CHUNK_PAUSE))

    while out and isinstance(out[0], Pause):
        out.pop(0)
    while out and isinstance(out[-1], Pause):
        out.pop()
    return out


def _chunk_items(items: list[Say | Pause], max_words: int = 24) -> list[Say | Pause]:
    """Re-merge adjacent short speech spans separated by micro-breath pauses into natural Qwen chunks."""
    merged: list[Say | Pause] = []
    i = 0
    while i < len(items):
        item = items[i]
        if isinstance(item, Say):
            text = item.text
            j = i + 1
            while (
                j + 1 < len(items)
                and isinstance(items[j], Pause)
                and items[j].seconds <= 0.12
                and isinstance(items[j + 1], Say)
                and len(text.split()) + len(items[j + 1].text.split()) <= max_words
            ):
                text = f"{text} {items[j + 1].text}"
                j += 2
            merged.append(Say(text))
            i = j
        else:
            merged.append(item)
            i += 1
    return merged


class QwenMLXVoice:
    """Qwen3-TTS Base voice-cloning engine on Apple Silicon MLX matching the ``TurboVoice`` API."""

    def __init__(
        self,
        reference: Path | str | None = None,
        *,
        model_id: str | None = None,
        whisper_model: str | None = None,
        language: str | None = None,
    ):
        self.reference = Path(reference) if reference else None
        self.model_id = (model_id or os.getenv("QWEN_TTS_MODEL", DEFAULT_QWEN_MODEL)).strip()
        self.whisper_model = (whisper_model or os.getenv("WHISPER_MLX_MODEL", DEFAULT_WHISPER_MODEL)).strip()
        self.language = (language or os.getenv("QWEN_TTS_LANGUAGE", "English")).strip()
        self.device = "mlx"
        self.variant = "qwen3-mlx"
        self._model = None
        self._sample_rate = SAMPLE_RATE
        # (str(path), mtime_ns) -> (mx_ref_audio, ref_text)
        self._ref_cache: dict[tuple[str, int], tuple[object, str]] = {}
        # (str(path), mtime_ns) -> normalized float32 numpy speaker embedding
        self._spk_emb_cache: dict[tuple[str, int], np.ndarray] = {}
        self._lock = threading.Lock()

    def _load(self):
        if self._model is None:
            from mlx_audio.tts.utils import load_model

            log.info("Loading Qwen3-TTS MLX model %s", self.model_id)
            model = load_model(self.model_id)
            self._model = model
            sr = getattr(model, "sample_rate", None)
            if isinstance(sr, (int, float)) and sr > 0:
                self._sample_rate = int(sr)
        return self._model

    def path_for(self, reference: Path | str | None = None) -> Path:
        chosen = Path(reference) if reference else self.reference
        if chosen is None:
            raise ValueError("No reference voice chosen")
        return chosen

    def _load_reference(self, reference: Path) -> tuple[object, str]:
        if not reference.exists():
            raise FileNotFoundError(f"Reference clip not found: {reference}")
        stat = reference.stat()
        txt_path = reference.with_suffix(".txt")
        txt_mtime = txt_path.stat().st_mtime_ns if txt_path.is_file() else 0
        key = (str(reference), max(stat.st_mtime_ns, txt_mtime))
        cached = self._ref_cache.get(key)
        if cached is not None:
            return cached

        # Load exact transcript sidecar, auto-transcribing once if missing or older than the clip.
        ref_text = ""
        if txt_path.is_file() and txt_path.stat().st_mtime_ns >= stat.st_mtime_ns:
            ref_text = " ".join(txt_path.read_text(encoding="utf-8").split())
        if not ref_text:
            ref_text = transcribe_reference(reference, whisper_model=self.whisper_model)
            txt_mtime = txt_path.stat().st_mtime_ns if txt_path.is_file() else txt_mtime
            key = (str(reference), max(stat.st_mtime_ns, txt_mtime))

        import mlx.core as mx

        wav = _load_mono_audio(reference, target_sr=self.sample_rate)
        mx_wav = mx.array(wav, dtype=mx.float32)
        mx.eval(mx_wav)
        entry = (mx_wav, ref_text)
        # Keep cache keyed cleanly by newest mtime for this clip path.
        self._ref_cache = {k: v for k, v in self._ref_cache.items() if k[0] != str(reference)}
        self._ref_cache[key] = entry
        self._spk_emb_cache = {k: v for k, v in self._spk_emb_cache.items() if k[0] != str(reference)}
        return entry

    def _ref_speaker_embedding(self, model, reference: Path, ref_audio) -> np.ndarray | None:
        if getattr(model, "speaker_encoder", None) is None or not hasattr(model, "extract_speaker_embedding"):
            return None
        stat = reference.stat()
        txt_path = reference.with_suffix(".txt")
        txt_mtime = txt_path.stat().st_mtime_ns if txt_path.is_file() else 0
        key = (str(reference), max(stat.st_mtime_ns, txt_mtime))
        cached = self._spk_emb_cache.get(key)
        if cached is not None:
            return cached
        try:
            emb_mx = model.extract_speaker_embedding(ref_audio, sr=self._sample_rate)
            emb = np.asarray(emb_mx, dtype=np.float32).reshape(-1)
            norm = float(np.linalg.norm(emb))
            if norm > 1e-8:
                emb = emb / norm
                self._spk_emb_cache[key] = emb
                return emb
        except Exception as exc:  # noqa: BLE001
            log.debug("Speaker embedding extraction skipped for %s: %s", reference.name, exc)
        return None

    def _speaker_cosine_similarity(self, model, wav_np: np.ndarray, ref_emb: np.ndarray | None) -> float | None:
        if ref_emb is None or wav_np.size < int(0.8 * self._sample_rate):
            return None
        try:
            import mlx.core as mx

            cand_mx = mx.array(wav_np.astype(np.float32, copy=False), dtype=mx.float32)
            emb_mx = model.extract_speaker_embedding(cand_mx, sr=self._sample_rate)
            emb = np.asarray(emb_mx, dtype=np.float32).reshape(-1)
            norm = float(np.linalg.norm(emb))
            if norm <= 1e-8:
                return None
            return float(np.dot(emb / norm, ref_emb))
        except Exception as exc:  # noqa: BLE001
            log.debug("Speaker similarity check failed: %s", exc)
            return None

    def _generate_one_raw(
        self,
        model,
        spoken: str,
        ref_audio,
        ref_text: str,
        *,
        temp: float,
        tp: float,
        tk: int,
        rp: float,
    ) -> np.ndarray:
        pieces: list[np.ndarray] = []
        for result in model.generate(
            text=spoken,
            ref_audio=ref_audio,
            ref_text=ref_text,
            lang_code=self.language,
            temperature=temp,
            top_p=tp,
            top_k=tk,
            repetition_penalty=rp,
            split_pattern="\n",
            verbose=False,
        ):
            arr = np.asarray(result.audio, dtype=np.float32).reshape(-1)
            if arr.size:
                pieces.append(arr)
        if not pieces:
            return np.zeros(0, dtype=np.float32)
        return np.concatenate(pieces) if len(pieces) > 1 else pieces[0]

    def _verify_or_retry_speaker(
        self,
        model,
        spoken: str,
        raw: np.ndarray,
        ref_path: Path,
        ref_audio,
        ref_text: str,
        *,
        temp: float,
        tp: float,
        tk: int,
        rp: float,
    ) -> np.ndarray:
        min_sim = float(os.getenv("QWEN_MIN_SPEAKER_SIM", str(QWEN_MIN_SPEAKER_SIM)))
        if min_sim <= 0.0 or raw.size < int(0.8 * self._sample_rate):
            return raw
        ref_emb = self._ref_speaker_embedding(model, ref_path, ref_audio)
        if ref_emb is None:
            return raw
        sim = self._speaker_cosine_similarity(model, raw, ref_emb)
        if sim is None or sim >= min_sim:
            return raw

        retry_temp = max(0.45, round(temp - 0.15, 2))
        retry_tp = min(0.80, tp)
        retry_tk = min(25, tk)
        retry_rp = max(1.35, rp)
        log.warning(
            "Speaker drift detected for %s (sim=%.3f < %.2f); retrying locked (temp=%.2f, top_p=%.2f, rp=%.2f): %r",
            ref_path.name, sim, min_sim, retry_temp, retry_tp, retry_rp, spoken[:70],
        )
        retry_raw = self._generate_one_raw(
            model, spoken, ref_audio, ref_text,
            temp=retry_temp, tp=retry_tp, tk=retry_tk, rp=retry_rp,
        )
        if retry_raw.size == 0:
            return raw
        sim2 = self._speaker_cosine_similarity(model, retry_raw, ref_emb)
        if sim2 is not None and sim2 > sim:
            log.info("Speaker retry improved %s (%.3f -> %.3f)", ref_path.name, sim, sim2)
            return retry_raw
        return raw

    @property
    def sample_rate(self) -> int:
        return self._sample_rate

    def _prepare_span_text(self, text: str) -> str:
        cleaned = _PARALINGUISTIC_TAG_RE.sub(" ", text or "")
        # Smooth hyphenated acronyms (e.g. T-S-M-C -> T S M C) for fluid Qwen pronunciation.
        cleaned = _HYPHEN_ACRONYM_RE.sub(lambda m: m.group(0).replace("-", " "), cleaned)
        for pat, repl in _QWEN_PRONUNCIATION_FIXUPS:
            cleaned = pat.sub(repl, cleaned)
        return " ".join(cleaned.split()) or (text or "")

    def say(
        self,
        text: str,
        *,
        reference: Path | str | None = None,
        temperature: float | None = None,
        top_p: float | None = None,
        top_k: int | None = None,
        repetition_penalty: float | None = None,
        pace: float = 1.0,
        exaggeration: float | None = None,
        cfg_weight: float | None = None,
    ) -> np.ndarray:
        """Synthesize one natural speech span using Qwen3-TTS ICL voice cloning."""
        del exaggeration, cfg_weight  # Chatterbox-specific controls
        model = self._load()
        spoken = self._prepare_span_text(text)
        if not spoken.strip():
            return np.zeros(0, dtype=np.float32)

        temp = QWEN_DEFAULT_TEMP if temperature is None else max(0.1, min(1.2, float(temperature)))
        tp = QWEN_DEFAULT_TOP_P if top_p is None else max(0.1, min(1.0, float(top_p)))
        rp = QWEN_DEFAULT_RP if repetition_penalty is None else max(1.0, min(2.0, float(repetition_penalty)))
        tk = QWEN_DEFAULT_TOP_K if top_k is None else int(top_k)

        ref_path = self.path_for(reference)
        with self._lock:
            ref_audio, ref_text = self._load_reference(ref_path)
            raw = self._generate_one_raw(
                model, spoken, ref_audio, ref_text,
                temp=temp, tp=tp, tk=tk, rp=rp,
            )
            if raw.size:
                raw = self._verify_or_retry_speaker(
                    model, spoken, raw, ref_path, ref_audio, ref_text,
                    temp=temp, tp=tp, tk=tk, rp=rp,
                )

        if raw.size == 0:
            return np.zeros(0, dtype=np.float32)
        adjusted = _adjust_pace(raw, float(pace or 1.0), self._sample_rate)
        return _clean_qwen_segment(adjusted, self._sample_rate)

    def silence(self, seconds: float) -> np.ndarray:
        return np.zeros(max(0, int(round(seconds * self._sample_rate))), dtype=np.float32)

    def render(
        self,
        script: str,
        *,
        beat: float | None = None,
        reference: Path | str | None = None,
        temperature: float | None = None,
        top_p: float | None = None,
        repetition_penalty: float | None = None,
        pace: float = 1.0,
        exaggeration: float | None = None,
        cfg_weight: float | None = None,
    ) -> tuple[np.ndarray, list[tuple[str, float, float]]]:
        """Voice a script, merging short sub-sentences for smoother Qwen3-TTS prosody."""
        raw_items = _parse_for_qwen(script) if beat is None else _parse_for_qwen(script, beat=beat or DEFAULT_BEAT)
        items = _chunk_items(raw_items, max_words=24)
        pieces: list[np.ndarray] = []
        marks: list[tuple[str, float, float]] = []
        cursor = 0

        for item in items:
            if isinstance(item, Pause):
                gap = self.silence(item.seconds)
                pieces.append(gap)
                cursor += gap.size
                continue
            if not isinstance(item, Say):
                continue
            audio = self.say(
                item.text,
                reference=reference,
                temperature=temperature,
                top_p=top_p,
                repetition_penalty=repetition_penalty,
                pace=pace,
                exaggeration=exaggeration,
                cfg_weight=cfg_weight,
            )
            start = cursor / self._sample_rate
            pieces.append(audio)
            cursor += audio.size
            marks.append((item.text, round(start, 2), round(cursor / self._sample_rate, 2)))

        gc.collect()
        _clear_mlx_cache()

        if not pieces:
            return np.zeros(0, dtype=np.float32), marks
        return np.concatenate(pieces), marks

    def render_batch(
        self,
        scripts: list[str],
        *,
        reference: Path | str | None = None,
        temperature: float | None = None,
        top_p: float | None = None,
        top_k: int | None = None,
        repetition_penalty: float | None = None,
        pace: float = 1.0,
        max_batch_size: int | None = None,
    ) -> list[np.ndarray]:
        """Batch-synthesize multiple scripts sharing one reference speaker via MLX ICL batching."""
        if not scripts:
            return []
        model = self._load()
        batch_cap = max(1, int(max_batch_size or os.getenv("QWEN_TTS_BATCH_SIZE", "6")))
        temp = QWEN_DEFAULT_TEMP if temperature is None else max(0.1, min(1.2, float(temperature)))
        tp = QWEN_DEFAULT_TOP_P if top_p is None else max(0.1, min(1.0, float(top_p)))
        rp = QWEN_DEFAULT_RP if repetition_penalty is None else max(1.0, min(2.0, float(repetition_penalty)))
        tk = QWEN_DEFAULT_TOP_K if top_k is None else int(top_k)

        outputs: list[np.ndarray | None] = [None] * len(scripts)
        single_slots: list[tuple[int, str]] = []

        for idx, script in enumerate(scripts):
            items = _chunk_items(_parse_for_qwen(script), max_words=24)
            say_items = [it for it in items if isinstance(it, Say)]
            has_pause = any(isinstance(it, Pause) for it in items)
            if not say_items:
                outputs[idx] = np.zeros(0, dtype=np.float32)
            elif len(say_items) == 1 and not has_pause and hasattr(model, "batch_generate"):
                spoken = self._prepare_span_text(say_items[0].text)
                if not spoken.strip():
                    outputs[idx] = np.zeros(0, dtype=np.float32)
                else:
                    single_slots.append((idx, spoken))
            else:
                audio, _ = self.render(
                    script,
                    reference=reference,
                    temperature=temperature,
                    top_p=top_p,
                    repetition_penalty=repetition_penalty,
                    pace=pace,
                )
                outputs[idx] = audio

        if single_slots:
            ref_path = self.path_for(reference)
            with self._lock:
                ref_audio, ref_text = self._load_reference(ref_path)
                for start in range(0, len(single_slots), batch_cap):
                    chunk = single_slots[start : start + batch_cap]
                    if len(chunk) == 1:
                        slot_idx, text = chunk[0]
                        raw = self._generate_one_raw(
                            model, text, ref_audio, ref_text,
                            temp=temp, tp=tp, tk=tk, rp=rp,
                        )
                        if raw.size:
                            raw = self._verify_or_retry_speaker(
                                model, text, raw, ref_path, ref_audio, ref_text,
                                temp=temp, tp=tp, tk=tk, rp=rp,
                            )
                        outputs[slot_idx] = _clean_qwen_segment(_adjust_pace(raw, float(pace or 1.0), self._sample_rate), self._sample_rate)
                        continue

                    texts = [t for _, t in chunk]
                    collected: dict[int, list[np.ndarray]] = {i: [] for i in range(len(chunk))}
                    for res in model.batch_generate(
                        texts=texts,
                        ref_audio=ref_audio,
                        ref_text=ref_text,
                        lang_code=self.language,
                        temperature=temp,
                        top_p=tp,
                        top_k=tk,
                        repetition_penalty=rp,
                        verbose=False,
                    ):
                        arr = np.asarray(res.audio, dtype=np.float32).reshape(-1)
                        seq_i = int(getattr(res, "sequence_idx", 0))
                        if arr.size and seq_i in collected:
                            collected[seq_i].append(arr)
                    for local_i, (slot_idx, text) in enumerate(chunk):
                        segs = collected[local_i]
                        raw = np.concatenate(segs) if len(segs) > 1 else (segs[0] if segs else np.zeros(0, dtype=np.float32))
                        if raw.size:
                            raw = self._verify_or_retry_speaker(
                                model, text, raw, ref_path, ref_audio, ref_text,
                                temp=temp, tp=tp, tk=tk, rp=rp,
                            )
                        outputs[slot_idx] = _clean_qwen_segment(_adjust_pace(raw, float(pace or 1.0), self._sample_rate), self._sample_rate)

            gc.collect()
            _clear_mlx_cache()

        return [out if out is not None else np.zeros(0, dtype=np.float32) for out in outputs]
