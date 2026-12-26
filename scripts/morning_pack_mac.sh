#!/usr/bin/env bash
# Hark Daily - Primary Morning Edition Runner for macOS (Apple Silicon MPS)
#
# Runs entirely locally on your Mac using the M3 Pro GPU (Metal Performance Shaders).
# Zero GCP components, zero cloud GPU billing, 100% free.
# Builds news stories for Vatzy and Mina + podcast banter, and publishes to Supabase.

set -euo pipefail

# Keep the Mac awake while running on AC power
if [ -z "${CAFFEINATED:-}" ] && command -v caffeinate >/dev/null 2>&1; then
  export CAFFEINATED=1
  exec caffeinate -i -s -m "$0" "$@"
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG_FILE="$ROOT/logs/morning_pack.log"
SERVICE_LOG="$ROOT/logs/voice_service_morning.log"

mkdir -p "$ROOT/logs"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_FILE"
}

log "============================================================"
log "Starting Hark Daily Morning Edition on macOS (Local M3 Pro)"
log "============================================================"

# Load project .env if present
if [ -f "$ROOT/.env" ]; then
  set -a
  source "$ROOT/.env"
  set +a
fi

# Strict local overrides: NEVER touch GCP
export GCE_MANAGE_VM="false"
export GCE_INSTANCE=""
export GCP_PROJECT=""
export AGY_ENABLED="true"
export AGY_MODEL="${AGY_MODEL:-gemini-helium-low}"
export AGY_CONCURRENCY="${AGY_CONCURRENCY:-4}"
export PODCAST_BATCH_DIALOGUES="true"
export PODCAST_INCLUDE_TEASERS="${PODCAST_INCLUDE_TEASERS:-false}"
export AUDIO_BITRATE="${AUDIO_BITRATE:-80}"
if [ -x "$ROOT/voice_service/.venv-mlx/bin/uvicorn" ]; then
  VOICE_UVICORN="$ROOT/voice_service/.venv-mlx/bin/uvicorn"
  export VOICE_BACKEND="${VOICE_BACKEND:-qwen3_mlx}"
  export QWEN_TTS_MODEL="${QWEN_TTS_MODEL:-mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit}"
  export QWEN_TTS_BATCH_SIZE="${QWEN_TTS_BATCH_SIZE:-6}"
  export VOICE_PACE="${VOICE_PACE:-1.0}"
else
  VOICE_UVICORN="$ROOT/voice_service/.venv/bin/uvicorn"
  export VOICE_BACKEND="${VOICE_BACKEND:-chatterbox}"
  export VOICE_PACE="${VOICE_PACE:-0.90}"
fi
export CHATTERBOX_VARIANT="standard"
export VOICE_TOPIC_MODULATION="true"
export VOICE_SERVICE_URL="http://127.0.0.1:8090"
export VOICE_DIR="$ROOT/voice_service/data/voices"
export PRELOAD_VOICE="1"
export PODCAST_ENABLED="true"
export PODCAST_HOSTS="vatzy_reference,mina_reference"
export STORY_VOICE="vatzy_reference+mina_reference"
export STORY_VOICES="vatzy_reference+mina_reference"
export VOICE_TEMPERATURE="0.78"
export VOICE_TOP_P="0.96"
export VOICE_REPETITION_PENALTY="1.15"
export VOICE_EXAGGERATION="0.50"
export VOICE_CFG_WEIGHT="0.33"
export PYTORCH_MPS_HIGH_WATERMARK_RATIO="${PYTORCH_MPS_HIGH_WATERMARK_RATIO:-0.6}"
export PYTORCH_MPS_LOW_WATERMARK_RATIO="${PYTORCH_MPS_LOW_WATERMARK_RATIO:-0.4}"
VOICE_MAX_REQUESTS="${VOICE_MAX_REQUESTS:-60}"

MANAGED_VOICE=0
VOICE_PID=""
VOICE_STOP_FILE=""
VOICE_CHILD_PID_FILE=""
WAKE_SCHEDULED=0

cleanup() {
  local exit_code=$?
  trap - EXIT INT TERM

  # Guarantee tomorrow's 04:58 hardware wake is scheduled even on failure (lid-shut safety)
  if [ "$WAKE_SCHEDULED" -eq 0 ] && [ -x "$ROOT/scripts/schedule_wake.sh" ]; then
    WAKE_SCHEDULED=1
    "$ROOT/scripts/schedule_wake.sh" morning 2>&1 | tee -a "$LOG_FILE" || true
  fi

  if [ "$MANAGED_VOICE" -eq 1 ]; then
    log "Shutting down local voice service (PID: $VOICE_PID)..."
    if [ -n "$VOICE_STOP_FILE" ]; then
      : > "$VOICE_STOP_FILE" 2>/dev/null || true
    fi
    local child_pid=""
    if [ -n "$VOICE_CHILD_PID_FILE" ] && [ -f "$VOICE_CHILD_PID_FILE" ]; then
      child_pid="$(cat "$VOICE_CHILD_PID_FILE" 2>/dev/null || true)"
    fi
    if [ -n "$child_pid" ]; then
      kill "$child_pid" 2>/dev/null || true
      local i=0
      while [ "$i" -lt 10 ] && kill -0 "$child_pid" 2>/dev/null; do
        sleep 0.5
        i=$((i + 1))
      done
      if kill -0 "$child_pid" 2>/dev/null; then
        kill -9 "$child_pid" 2>/dev/null || true
      fi
    fi
    if [ -n "$VOICE_PID" ]; then
      pkill -P "$VOICE_PID" 2>/dev/null || true
      kill "$VOICE_PID" 2>/dev/null || true
      wait "$VOICE_PID" 2>/dev/null || true
    fi
    rm -f "$VOICE_STOP_FILE" "$VOICE_CHILD_PID_FILE" 2>/dev/null || true
    log "Voice service stopped."
  fi

  exit "$exit_code"
}
trap cleanup EXIT INT TERM

# Reuse an already-running healthy voice service untouched; otherwise launch supervised MPS uvicorn
if curl -sf --connect-timeout 1 http://127.0.0.1:8090/health | grep -q '"device"'; then
  log "✓ Existing local voice service at http://127.0.0.1:8090 is healthy; reusing untouched."
else
  MANAGED_VOICE=1
  : > "$SERVICE_LOG"
  VOICE_STOP_FILE="$(mktemp "${TMPDIR:-/tmp}/hark_voice_stop.XXXXXX")" && rm -f "$VOICE_STOP_FILE"
  VOICE_CHILD_PID_FILE="$(mktemp "${TMPDIR:-/tmp}/hark_voice_pid.XXXXXX")"

  if [ "$VOICE_BACKEND" = "qwen3_mlx" ]; then
    log "Starting local Qwen3-TTS MLX voice service ($QWEN_TTS_MODEL) on Apple Silicon..."
    cd "$ROOT/voice_service"
    (
      while [ ! -f "$VOICE_STOP_FILE" ]; do
        "$VOICE_UVICORN" api.app:app \
          --host 127.0.0.1 \
          --port 8090 \
          >> "$SERVICE_LOG" 2>&1 &
        UVICORN_PID=$!
        echo "$UVICORN_PID" > "$VOICE_CHILD_PID_FILE"
        wait "$UVICORN_PID" || true
        [ -f "$VOICE_STOP_FILE" ] && break
        sleep 1
      done
    ) &
    VOICE_PID=$!
  else
    log "Starting local Chatterbox (standard non-Turbo) voice service on Apple Silicon MPS (max ${VOICE_MAX_REQUESTS} reqs/worker)..."
    cd "$ROOT/voice_service"
    (
      while [ ! -f "$VOICE_STOP_FILE" ]; do
        "$VOICE_UVICORN" api.app:app \
          --host 127.0.0.1 \
          --port 8090 \
          --limit-max-requests "$VOICE_MAX_REQUESTS" \
          --timeout-graceful-shutdown 120 \
          >> "$SERVICE_LOG" 2>&1 &
        UVICORN_PID=$!
        echo "$UVICORN_PID" > "$VOICE_CHILD_PID_FILE"
        wait "$UVICORN_PID" || true
        [ -f "$VOICE_STOP_FILE" ] && break
        sleep 1
      done
    ) &
    VOICE_PID=$!
  fi

  # Wait for local voice service to report healthy
  log "Waiting for local voice service at http://127.0.0.1:8090/health..."
  HEALTHY=0
  for i in $(seq 1 60); do
    if curl -s --connect-timeout 2 http://127.0.0.1:8090/health | grep -q '"device"'; then
      HEALTHY=1
      log "✓ Local voice service is online and ready (took ${i}s)!"
      break
    fi
    sleep 1
  done

  if [ "$HEALTHY" -ne 1 ]; then
    log "ERROR: Local voice service failed to report healthy within 60s."
    tail -n 30 "$SERVICE_LOG" >> "$LOG_FILE"
    exit 1
  fi
fi

# Run the storypack generation pipeline (voicing stories & podcast on M3 Pro, pushing to Supabase)
# Morning edition voices all three regions (Canada, US, and India)
cd "$ROOT"
TARGET_EDITION="${EDITION:-ca,us,in}"
log "Running briefing pack generation for ${TARGET_EDITION} editions (voicing on M3 Pro, pushing to Supabase)..."
"$ROOT/.venv/bin/python" -m app pack --edition "$TARGET_EDITION" --notify "$@" >> "$LOG_FILE" 2>&1

log "✓ Morning Edition successfully published to Supabase!"

# Option B Relay: Queue tomorrow's morning edition wake event (04:58) - Evening batch paused
if [ -x "$ROOT/scripts/schedule_wake.sh" ]; then
  WAKE_SCHEDULED=1
  "$ROOT/scripts/schedule_wake.sh" morning 2>&1 | tee -a "$LOG_FILE" || true
fi

# Generate and dispatch the automated Daily Run Report (saves report, macOS banner, email/webhook if configured)
log "Generating and dispatching Morning Run Report..."
"$ROOT/.venv/bin/python" -m app.run_report --edition morning --send >> "$LOG_FILE" 2>&1 || true

log "============================================================"
