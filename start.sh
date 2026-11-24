#!/bin/sh
# Super Codex - start the desktop window (Electron) when it is installed,
# otherwise the server plus an Edge/Chrome app window. Extra arguments go to the launcher.
cd "$(dirname "$0")" || exit 1
unset ELECTRON_RUN_AS_NODE
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.18+ is required: https://nodejs.org/" >&2
  exit 1
fi
# The launcher checks the Node version, starts Electron detached (this shell returns at once)
# or falls back to the browser app window when Electron's binary has not been downloaded.
exec node bin/super-codex.mjs --desktop "$@"
