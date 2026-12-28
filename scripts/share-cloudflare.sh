#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

REPO_DIR=""
PORT=4174
LOCAL_PORT=""
READ_ONLY=1
TOKEN_FILE=""
VF_BIN=""
TIMEOUT_SEC=30

usage() {
  cat <<'EOF'
Usage:
  scripts/share-cloudflare.sh --repo <dir> [options]

Start a zero-residue Cloudflare Quick Tunnel for VideoFlow GUI (`vf serve`).
No domain, no Cloudflare account, no virtual NIC (zero conflict with Clash/VPN).
Press Ctrl+C to stop both `vf serve` and `cloudflared` and clean up completely.

Options:
  --repo <dir>          Path to the Git/LFS video repository (required)
  --port <n>            Local port for the shared VF instance (default: 4174)
  --local-port <n>      Optional extra local-only port (full read-write, no token)
  --read-write          Allow remote edits (Apply/Save/Checkout/Release).
                        By default, remote sharing runs in --read-only mode.
  --token-file <path>   Read VF_ACCESS_TOKEN (>=16 bytes) from a file instead of
                        generating an ephemeral random token in memory.
  --vf-bin <path>       Path to `vf` binary (default: auto-detect `vf` or dist/cli.js)
  --timeout <sec>       Seconds to wait for Cloudflare tunnel URL (default: 30)
  -h, --help            Show this help message

Examples:
  # Read-only review link with ephemeral random password
  scripts/share-cloudflare.sh --repo /path/to/video-repo

  # Host full access on 4173 + remote read-only share on 4174
  scripts/share-cloudflare.sh --repo /path/to/video-repo --local-port 4173

  # Allow remote collaborators to Apply/Save/Release
  scripts/share-cloudflare.sh --repo /path/to/video-repo --read-write
EOF
}

die() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      [ "$#" -ge 2 ] || die "Missing value for --repo"
      REPO_DIR="$2"
      shift 2
      ;;
    --port)
      [ "$#" -ge 2 ] || die "Missing value for --port"
      PORT="$2"
      shift 2
      ;;
    --local-port)
      [ "$#" -ge 2 ] || die "Missing value for --local-port"
      LOCAL_PORT="$2"
      shift 2
      ;;
    --read-write)
      READ_ONLY=0
      shift
      ;;
    --token-file)
      [ "$#" -ge 2 ] || die "Missing value for --token-file"
      TOKEN_FILE="$2"
      shift 2
      ;;
    --vf-bin)
      [ "$#" -ge 2 ] || die "Missing value for --vf-bin"
      VF_BIN="$2"
      shift 2
      ;;
    --timeout)
      [ "$#" -ge 2 ] || die "Missing value for --timeout"
      TIMEOUT_SEC="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
    *)
      if [ -z "$REPO_DIR" ]; then
        REPO_DIR="$1"
        shift
      else
        die "Unexpected argument: $1"
      fi
      ;;
  esac
done

[ -n "$REPO_DIR" ] || die "Missing required --repo <dir>. Run with --help for usage."
[ -d "$REPO_DIR" ] || die "Repository directory does not exist: $REPO_DIR"
REPO_DIR="$(cd "$REPO_DIR" && pwd)"

if ! git -C "$REPO_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  die "Not a Git repository: $REPO_DIR"
fi

case "$PORT" in
  ''|*[!0-9]*) die "Invalid --port: $PORT" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  die "Port out of range (1-65535): $PORT"
fi

if [ -n "$LOCAL_PORT" ]; then
  case "$LOCAL_PORT" in
    ''|*[!0-9]*) die "Invalid --local-port: $LOCAL_PORT" ;;
  esac
  if [ "$LOCAL_PORT" -lt 1 ] || [ "$LOCAL_PORT" -gt 65535 ]; then
    die "Local port out of range (1-65535): $LOCAL_PORT"
  fi
  if [ "$LOCAL_PORT" = "$PORT" ]; then
    die "--local-port and --port must be different."
  fi
fi

command -v cloudflared >/dev/null 2>&1 || die "cloudflared is not installed. Install it with: brew install cloudflared"

# Resolve vf invocation
VF_CMD=()
if [ -n "$VF_BIN" ]; then
  [ -x "$VF_BIN" ] || die "Specified --vf-bin is not executable: $VF_BIN"
  VF_CMD=("$VF_BIN")
elif command -v vf >/dev/null 2>&1; then
  VF_CMD=("$(command -v vf)")
elif [ -f "${PROJECT_ROOT}/dist/cli.js" ]; then
  command -v node >/dev/null 2>&1 || die "node is required to run ${PROJECT_ROOT}/dist/cli.js"
  VF_CMD=("node" "${PROJECT_ROOT}/dist/cli.js")
else
  die "Cannot find 'vf' in PATH or ${PROJECT_ROOT}/dist/cli.js. Run 'npm run build' or install vf first."
fi

# Resolve access token (in-memory random token by default)
ACCESS_TOKEN=""
TOKEN_SOURCE="ephemeral (in-memory)"
if [ -n "$TOKEN_FILE" ]; then
  [ -f "$TOKEN_FILE" ] || die "Token file does not exist: $TOKEN_FILE"
  ACCESS_TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
  TOKEN_SOURCE="file: $TOKEN_FILE"
elif [ -n "${VF_ACCESS_TOKEN:-}" ]; then
  ACCESS_TOKEN="$VF_ACCESS_TOKEN"
  TOKEN_SOURCE="env: VF_ACCESS_TOKEN"
else
  if command -v openssl >/dev/null 2>&1; then
    ACCESS_TOKEN="$(openssl rand -hex 24)"
  elif command -v node >/dev/null 2>&1; then
    ACCESS_TOKEN="$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))")"
  else
    die "Neither openssl nor node is available to generate a random token."
  fi
fi

TOKEN_BYTES="$(printf '%s' "$ACCESS_TOKEN" | wc -c | tr -d ' ')"
if [ "$TOKEN_BYTES" -lt 16 ]; then
  die "Access token must be at least 16 bytes (got ${TOKEN_BYTES})."
fi

CF_LOG="$(mktemp "${TMPDIR:-/tmp}/vf-cloudflared.XXXXXX.log")"
CF_PID=""
VF_SHARE_PID=""
VF_LOCAL_PID=""
CLEANED=0

cleanup() {
  if [ "$CLEANED" -eq 1 ]; then
    return
  fi
  CLEANED=1
  printf '\nStopping VideoFlow share and Cloudflare tunnel...\n'
  if [ -n "$VF_SHARE_PID" ]; then
    kill "$VF_SHARE_PID" 2>/dev/null || true
  fi
  if [ -n "$VF_LOCAL_PID" ]; then
    kill "$VF_LOCAL_PID" 2>/dev/null || true
  fi
  if [ -n "$CF_PID" ]; then
    kill "$CF_PID" 2>/dev/null || true
  fi
  rm -f "$CF_LOG"
  printf 'Stopped and cleaned up. Zero local residue.\n'
}
trap cleanup INT TERM EXIT

printf 'Starting Cloudflare Quick Tunnel -> http://127.0.0.1:%s ...\n' "$PORT"
cloudflared tunnel --url "http://127.0.0.1:${PORT}" --no-autoupdate >"$CF_LOG" 2>&1 &
CF_PID=$!

PUBLIC_ORIGIN=""
DEADLINE=$((SECONDS + TIMEOUT_SEC))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  if ! kill -0 "$CF_PID" 2>/dev/null; then
    printf 'cloudflared exited unexpectedly. Log output:\n' >&2
    cat "$CF_LOG" >&2
    exit 1
  fi
  PUBLIC_ORIGIN="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$CF_LOG" | head -n 1 || true)"
  if [ -n "$PUBLIC_ORIGIN" ]; then
    break
  fi
  sleep 0.5
done

if [ -z "$PUBLIC_ORIGIN" ]; then
  printf 'Timed out waiting %ss for Cloudflare tunnel URL. Log output:\n' "$TIMEOUT_SEC" >&2
  cat "$CF_LOG" >&2
  exit 1
fi

# Start shared VF instance
VF_ARGS=(serve --repo "$REPO_DIR" --port "$PORT" --public-origin "$PUBLIC_ORIGIN")
MODE_LABEL="read-write (remote edits enabled)"
if [ "$READ_ONLY" -eq 1 ]; then
  VF_ARGS+=(--read-only)
  MODE_LABEL="read-only (--read-only)"
fi

VF_ACCESS_TOKEN="$ACCESS_TOKEN" "${VF_CMD[@]}" "${VF_ARGS[@]}" &
VF_SHARE_PID=$!

# Optionally start a local-only full-access instance
if [ -n "$LOCAL_PORT" ]; then
  "${VF_CMD[@]}" serve --repo "$REPO_DIR" --port "$LOCAL_PORT" &
  VF_LOCAL_PID=$!
fi

sleep 1
if ! kill -0 "$VF_SHARE_PID" 2>/dev/null; then
  die "vf serve failed to start on port ${PORT}."
fi
if [ -n "$VF_LOCAL_PID" ] && ! kill -0 "$VF_LOCAL_PID" 2>/dev/null; then
  die "Local vf serve failed to start on port ${LOCAL_PORT}."
fi

printf '\n'
printf '============================================================\n'
printf 'VideoFlow Cloudflare Quick Tunnel is READY\n'
printf '============================================================\n'
printf 'Repository    : %s\n' "$REPO_DIR"
printf 'Mode          : %s\n' "$MODE_LABEL"
printf 'Remote URL    : %s\n' "$PUBLIC_ORIGIN"
printf 'Access Token  : %s (%s)\n' "$ACCESS_TOKEN" "$TOKEN_SOURCE"
if [ -n "$LOCAL_PORT" ]; then
  printf 'Local URL     : http://127.0.0.1:%s (full access, local only)\n' "$LOCAL_PORT"
fi
printf 'Deep Link     : %s/?sha=<fullSha>&filter=all\n' "$PUBLIC_ORIGIN"
printf '                (NEVER put the token in the URL)\n'
printf '------------------------------------------------------------\n'
printf 'Press Ctrl+C to stop and tear down the tunnel.\n'
printf '============================================================\n'

# Wait until either cloudflared or the shared vf process exits
while kill -0 "$CF_PID" 2>/dev/null && kill -0 "$VF_SHARE_PID" 2>/dev/null; do
  if [ -n "$VF_LOCAL_PID" ] && ! kill -0 "$VF_LOCAL_PID" 2>/dev/null; then
    printf 'Local vf serve exited unexpectedly.\n' >&2
    exit 1
  fi
  sleep 1
done

printf 'A background process exited unexpectedly.\n' >&2
exit 1
