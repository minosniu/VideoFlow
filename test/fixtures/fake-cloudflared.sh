#!/bin/sh
set -eu

MODE="${FAKE_CLOUDFLARED_MODE:-ready}"
URL="${FAKE_CLOUDFLARED_URL:-https://demo-session.trycloudflare.com}"

trap 'exit 0' INT TERM HUP

if [ "$MODE" = "exit-early" ]; then
  echo "error: simulated early failure" >&2
  exit 1
fi

if [ "$MODE" = "url-only" ]; then
  echo "Your quick Tunnel has been created! Visit it at: $URL" >&2
  while :; do sleep 1; done
fi

echo "Your quick Tunnel has been created! Visit it at: $URL" >&2
echo "Registered tunnel connection connIndex=0" >&2

if [ "$MODE" = "exit-late" ]; then
  sleep 0.2
  echo "error: simulated late failure" >&2
  exit 2
fi

while :; do sleep 1; done
