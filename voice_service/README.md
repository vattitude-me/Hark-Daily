# Hark Daily — Voice Service

Local **Qwen3-TTS (MLX)** / **Chatterbox-Turbo** neural text-to-speech service running on Apple Silicon.

## Overview

A lightweight FastAPI service exposing endpoints to synthesize news stories and dialogue using zero-shot voice cloning. Reference voice clips reside in `data/voices/` (`vatzy_reference` and `mina_reference` are used in production, with optional sober register variants under `data/voices/styles/`).

## Directory Layout

```text
api/            FastAPI application and endpoints (:8090)
turbo_voice/    Chatterbox-Turbo engine, span timing, and emotion tag parser
data/voices/    Reference audio clips (.wav) and conditioned embeddings (.pt)
scripts/        Smoke test scripts (smoke.py, api_smoke.py)
tests/          Unit tests for the text processing layer
```

## Requirements

- Python 3.11
- Apple Silicon Mac (`mps` acceleration enabled)
- Reference voice clips (`.wav`, 10–15 seconds of clean speech)

## Quickstart

```bash
# Set up Python 3.11 environment
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python -e .

# Run FastAPI server
.venv/bin/uvicorn api.app:app --host 127.0.0.1 --port 8090
```

Environment: `VOICE_DIR` (default `data/voices`), `VOICE_REFERENCE` (default
`$VOICE_DIR/reference.wav`), `VOICE_CONDS_CACHE` (default on). See `.env.example`.

## Adding or replacing a voice

Every clip in `data/voices/` is a voice, and its filename is the id callers ask for with
`?voice=`. So a new narrator is one file plus three registrations: drop it in, then name
it where the pack is built (`app/storypack.py`), in the PWA (`web/js/api.js`), and in the
Android app (`pipeline/Voices.kt`). Adding the id to `STORY_VOICES` is what makes the
nightly pack render it.

```sh
python scripts/add-voice.py --id nora_reference --name Nora --gender female --audio clip.m4a
```

The helper resamples to mono 24 kHz, trims the silence at each end, checks the length
(Chatterbox refuses anything at or under 5 seconds, and 8–30 seconds clones best), clears
the stale `.conds.pt` embedding, and prints the exact registration lines.

Replacing the voice behind an existing narrator — a different reference for Vatzy, say —
is the same command with `--id vatzy_reference --force` (or use `scripts/prepare_voice.py` for full studio cleanup, pause tightening, and `mlx-whisper` transcription). Nothing re-records by itself
afterwards: the pack reuses a clip whose article URL has not changed, so re-voice with
`python -m app pack --voice vatzy_reference --force`. On the deployment the directory is
bind-mounted, so the new clip needs no image rebuild. A re-voice writes the same storage
path, which is uploaded with a day-long cache header, so a listener may hear the old
recording for up to a day (the day being re-voiced is usually the current one, which is
already fresh).

## Voice conditionals cache

Embedding a reference clip via `prepare_conditionals()` is the only expensive
per-voice step: it loads the WAV, loudness-normalises it and runs the voice encoder.
The engine already keeps the result in memory, and it also writes it next to the clip
as `<clip>.turbo-v1.conds.pt`, so a restart — or a fresh cloud container — skips it
entirely. It is derived data tied to the model build and lives under `data/`, so it is
git-ignored; delete it (or bump `CONDS_STAMP` in `turbo_voice/engine.py`) after a model
upgrade. Set `VOICE_CONDS_CACHE=0` to turn it off.

## Running in Docker

Two images ship here. The service has no authentication, so run it on a trusted network.

**CPU — any machine without an NVIDIA GPU, including an Apple Silicon Mac.** Docker Desktop
on macOS cannot reach the GPU or MPS, so rendering is CPU-only and slower than running
natively (below), but the image is self-contained and a fair stand-in for a cloud host.

```sh
docker compose up --build        # then open http://localhost:8090/docs
```

`docker compose` builds `Dockerfile.cpu`, publishes port 8090, keeps the weights in a named
volume and bind-mounts `data/voices/` so you can drop in a voice without a rebuild.

**GPU — a Linux host with an NVIDIA GPU.** Faster, and what a cloud deployment would use:

```sh
docker build -t morning-brief-voice .
docker run --gpus all -p 8090:8090 \
  -v voice-models:/models \
  -v "$PWD/data/voices:/app/data/voices" \
  morning-brief-voice
```

`pick_device()` picks `cuda` when a GPU is present, then `mps`, then CPU. Mount a volume at
`HF_HOME` so the model weights and the `.conds.pt` files survive restarts.

### Letting the web app call it

The service sends CORS headers, so a page on another origin can call it directly.
`VOICE_CORS_ORIGINS` is a comma-separated allowlist and defaults to `*` for local dev:

```
VOICE_CORS_ORIGINS=http://localhost:5173,https://your-app.vercel.app
```

```js
const res = await fetch('http://localhost:8090/synthesize?format=mp3', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ text: 'Good morning!', voice: 'vatzy_reference' }),
});
const clip = await res.blob();   // audio/mpeg; X-Duration holds the length in seconds
```

For a nightly batch, scale the service to zero and start it on a schedule — see
`scripts/batch.py`, which voices a JSON pack of stories to one WAV each plus an
`index.json` of durations and marks, exactly what the app concatenates per user.

### Without Docker (Apple Silicon, fastest)

MPS is unavailable inside a container, so on a Mac the quickest route is a native venv:

```sh
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python -e .
.venv/bin/uvicorn --app-dir . api.app:app --host 0.0.0.0 --port 8090
```

## Endpoints

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/health` | — | device, sample rate, reference status |
| GET | `/voices` | — | reference clips on disk |
| POST | `/synthesize` | `{"text": "...", "beat": 0.45}` | `audio/wav` |
| POST | `/news/sample` | `{"text": "..."}` | JSON: base64 audio, timing marks, warnings |

`/news/sample` with no body renders the built-in sample bulletin, which is the
quickest way to hear the voice and see the pause timings.

## Choosing a voice

Drop any number of clips into `data/voices/`. Each becomes a selectable voice by
its **filename without the extension**, and the caller picks one per request:

```json
{ "text": "Hello there.", "voice": "vatzy_reference" }
```

`GET /voices` lists them with durations and a `usable` flag — Chatterbox requires
a reference longer than 5 seconds. If a `data/voices/reference.wav` exists it is
the default when `voice` is omitted; otherwise the first usable clip is used.

## Trying it from Postman

Import `docs/postman/Morning_Brief_v2_Voice.postman_collection.json`, or follow
along by hand. The server listens on all interfaces, so use either address:

- `http://127.0.0.1:8090` — same machine
- `http://10.0.0.130:8090` — anywhere on your LAN

Interactive docs (Swagger UI, no setup needed): `http://10.0.0.130:8090/docs`

**Get an audio file back — `POST /synthesize`**

- Body: raw JSON
- Payload:

```json
{
  "text": "Good morning! [[pause:0.6]] The port strike is over... [sigh] it was a long week.",
  "voice": "vatzy_reference"
}
```

- In Postman choose **Send and Download** to save the `.wav`; the response is
  `audio/wav`. Useful response headers: `X-Duration`, `X-Voice`, `X-Sample-Rate`.

**Get JSON with timings — `POST /news/sample`**

Same body (or `{}` for the built-in bulletin). Returns `duration`, `spans`, a
`marks` array of start/end times, any `warnings`, and the audio as base64.

## Writing for the voice

Chatterbox reads ordinary punctuation well — commas, full stops and question
marks all land naturally. On top of that:

- `[[pause:0.8]]` — silence for that many seconds (max 5)
- `...` or `…` — one beat of silence (default 0.45s, set with `beat`)
- a blank line — a paragraph break, also one beat
- `[sigh]`, `[chuckle]`, `[laugh]`, `[cough]`, `[gasp]`, `[groan]`, `[sniffle]`, `[yawn]`

The paralinguistic tags are the model's own: it *performs* the sound, which is
far more convincing than synthesised breath. Use them sparingly.

**Why we insert silence ourselves:** Chatterbox's internal `punc_norm()`
rewrites `…` to `, ` and `—` to `-`, so punctuation alone can never produce a
real beat. The text layer splits the script into spans and pauses, voices each
span, and joins them with exact silence — the same "voice each beat, then stitch"
approach v1 uses.

### Seamless Zero-Crossing Audio Stitching
For long compound sentences, the text processor divides input clauses at grammatical boundaries and synthesizes them individually. Sub-clips are stitched using zero-crossing point alignment, preventing phase discontinuities, clipping noise, and click artifacts.

### Memory Stability (MPS Cache Clean & GC)
On Apple Silicon, Metal Performance Shaders can retain tensor cache buffers across successive inferences. The FastAPI `/synthesize` endpoint automatically invokes:
```python
if torch.backends.mps.is_available():
    torch.mps.empty_cache()
gc.collect()
```
guaranteeing flat memory utilization during long multi-edition batch synthesis.

### Phonetic Lexicon & Profanity Safety
- **Phonetic Lexicon (`data/lexicon.json`)**: Expands financial and tech terminology (e.g. "Nvidia" -> "en-VID-ee-uh", "$4.2M" -> "four point two million dollars") before phonemization.
- **Broadcast Profanity Filter**: Zero-tolerance screening blocks profane text from reaching speech generation.

## Measured performance

On an M3 Pro (36 GB, MPS), Turbo renders at roughly **0.85–1.1× realtime**
including the pauses. A 10-minute briefing is therefore a ~10-minute build, which
suits a nightly batch. First call after a restart takes ~40 s to download and
warm the model.

## Gotchas

- **`setuptools<81` is required.** Chatterbox's watermarker (`perth`) imports
  `pkg_resources`, which setuptools 81+ removed. Without the pin the model fails
  to load with `TypeError: 'NoneType' object is not callable`.
- Turbo **ignores** `cfg_weight`, `exaggeration` and `min_p` — those apply to the
  original 500M Chatterbox, not Turbo. Pacing is controlled with `temperature`,
  `top_p` and our own silence.
- The `nano` flag is **not** in the PyPI release (0.1.7); Nano needs an install
  from source. This service is for the GPU/MPS host.
- Every output carries Resemble's inaudible PerTh watermark.
- Cloning a voice needs the speaker's consent.

## Integration with the worker

The parent worker picks its TTS engine through `app/tts/`: every engine
implements the same `Engine` protocol (`status()`, `voices()`, `synthesize()`)
and is switched on with `TTS_ENGINES`. This service is that idea moved out of
process — a `turbo` engine in `app/tts/turbo.py` would just `POST /synthesize`
and hand back the WAV bytes, keeping PyTorch out of the worker image.

`SAMPLE_RATE` is 24 kHz here, matching `app/tts`, so the audio needs no
resampling.

## Tests

```sh
.venv/bin/python -m pytest -q
```
