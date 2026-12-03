#!/bin/bash
# Double-click this file to start Joint Speaker and open a new party in Chrome.
# Keep the Terminal window it opens running during the party; close it to stop.

cd "$(dirname "$0")" || exit 1
export PATH="$PATH:$HOME/.local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin"

pause_if_tty() {
  if [ -t 0 ]; then
    read -r -p "$1" _
  fi
}

has_node22() {
  command -v node >/dev/null 2>&1 &&
    node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' >/dev/null 2>&1
}

if ! has_node22; then
  for dir in "/opt/homebrew/bin" "/usr/local/bin" "$HOME/.volta/bin"; do
    if [ -x "$dir/node" ]; then
      PATH="$dir:$PATH"
      export PATH
      has_node22 && break
    fi
  done
fi

if ! has_node22 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi

if ! has_node22 && command -v fnm >/dev/null 2>&1; then
  eval "$(fnm env 2>/dev/null)" >/dev/null 2>&1
fi

if ! has_node22; then
  echo
  echo "  Joint Speaker requires Node.js 22 or newer. Get it from https://nodejs.org, then double-click this file again."
  echo
  pause_if_tty "  Press Return to close."
  exit 1
fi

if ! node --input-type=module -e 'for (const name of ["werift", "ws", "qrcode", "libopus-wasm"]) import.meta.resolve(name)' >/dev/null 2>&1; then
  echo "  First run: installing…"
  if ! npm install --silent; then
    pause_if_tty "  Install failed. Press Return to close."
    exit 1
  fi
fi

EXPLICIT_PORT="${PORT:-}"
PORT="${PORT:-3000}"
case "$PORT" in
  ''|*[!0-9]*) PORT=3000; EXPLICIT_PORT="" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  PORT=3000
  EXPLICIT_PORT=""
fi

is_joint_speaker() {
  curl -fsS --max-time 1 "http://127.0.0.1:$1/api/info" 2>/dev/null | grep -q '"lan"'
}

is_port_busy() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

open_browser() {
  for app in "Google Chrome" "Brave Browser" "Microsoft Edge" "Arc" "Chromium" "Google Chrome Canary"; do
    for root in "/Applications" "$HOME/Applications"; do
      if [ -d "$root/$app.app" ]; then
        open -a "$root/$app.app" "$URL" && return
      fi
    done
  done
  open "$URL"
}

if is_joint_speaker "$PORT"; then
  URL="http://localhost:$PORT/?host"
  echo
  echo "  Joint Speaker is already running — opening a new party."
  open_browser
  sleep 1
  exit 0
fi

if is_port_busy "$PORT"; then
  if [ -n "$EXPLICIT_PORT" ]; then
    echo
    echo "  Port $PORT is already in use by another app."
    echo "  Stop that app or choose another port:  PORT=3001 \"$0\""
    echo
    pause_if_tty "  Press Return to close."
    exit 1
  fi
  FOUND_PORT=""
  for candidate in 3001 3002 3003 3004 3005 3006 3007 3008 3009 3010; do
    if is_joint_speaker "$candidate"; then
      PORT="$candidate"
      URL="http://localhost:$PORT/?host"
      echo
      echo "  Joint Speaker is already running on port $PORT — opening a new party."
      open_browser
      sleep 1
      exit 0
    fi
    if [ -z "$FOUND_PORT" ] && ! is_port_busy "$candidate"; then
      FOUND_PORT="$candidate"
    fi
  done
  if [ -z "$FOUND_PORT" ]; then
    echo
    echo "  Ports 3000–3010 are all in use by other apps."
    echo
    pause_if_tty "  Press Return to close."
    exit 1
  fi
  PORT="$FOUND_PORT"
fi

URL="http://localhost:$PORT/?host"

PORT="$PORT" node server.js &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null; wait "$SERVER" 2>/dev/null' EXIT INT TERM HUP

# Wait until the server answers, then open the party.
READY=0
for _ in $(seq 1 50); do
  if is_joint_speaker "$PORT"; then
    READY=1
    break
  fi
  if ! kill -0 "$SERVER" 2>/dev/null; then
    break
  fi
  sleep 0.1
done

if [ "$READY" -ne 1 ]; then
  echo
  echo "  Joint Speaker could not start on port $PORT."
  echo
  pause_if_tty "  Press Return to close."
  exit 1
fi

open_browser

echo "  Keep this window open while the party is on. Close it to stop."
echo

# Keep the Mac (and its screen) awake for as long as the server runs.
if command -v caffeinate >/dev/null 2>&1; then
  caffeinate -dims -w "$SERVER" >/dev/null 2>&1 &
fi
wait "$SERVER"
