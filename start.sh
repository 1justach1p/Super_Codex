#!/bin/sh
# Server only on macOS/Linux. No browser is started.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.18+ is required: https://nodejs.org/" >&2
  exit 1
fi
exec node bin/super-codex.mjs "$@"
