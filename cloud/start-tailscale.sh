#!/usr/bin/env bash
# Khaoyu Note: start the relay locally and expose it only to your Tailscale tailnet.
# Prints the https://<machine>.<tailnet>.ts.net URL to paste into
# Khaoyu Settings > Account > Live sync server URL.
# Run with: bash cloud/start-tailscale.sh  (or chmod +x and ./cloud/start-tailscale.sh)
set -euo pipefail

PORT="${PORT:-8787}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_ROOT="$(dirname -- "$SCRIPT_DIR")"
RELAY_PATH="$REPO_ROOT/cloud/relay.mjs"
LOG_FILE="${TMPDIR:-/tmp}/khaoyu-relay.log"

fail() {
    echo "Error: $*" >&2
    exit 1
}

command -v node >/dev/null 2>&1 || fail "Node.js not found. Install it from https://nodejs.org and run this script again."
command -v tailscale >/dev/null 2>&1 || fail "Tailscale not found. Install it from https://tailscale.com/download and run this script again."
command -v curl >/dev/null 2>&1 || fail "curl not found. Install curl and run this script again."
[ -f "$RELAY_PATH" ] || fail "Relay not found at $RELAY_PATH. Run this script from the khaoyu-note repo."

relay_healthy() {
    curl -sf "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1
}

if relay_healthy; then
    echo "Relay already running on port ${PORT}."
else
    echo "Starting relay on port ${PORT}..."
    (cd "$REPO_ROOT" && PORT="$PORT" nohup node "cloud/relay.mjs" </dev/null >>"$LOG_FILE" 2>&1 &)
    for _ in 1 2 3 4 5 6 7 8 9 10; do
        if relay_healthy; then break; fi
        sleep 1
    done
    relay_healthy || fail "Relay did not answer on http://127.0.0.1:${PORT}/health. Port ${PORT} may already be in use by another program; see $LOG_FILE"
fi

if ! tailscale serve --bg "$PORT"; then
    fail "tailscale serve failed. Make sure Tailscale is running and signed in (run 'tailscale status'), then run this script again."
fi

if ! STATUS_JSON="$(tailscale status --json)"; then
    fail "Could not run 'tailscale status --json'. Make sure Tailscale is running and signed in."
fi

DNS_NAME=""
if command -v jq >/dev/null 2>&1; then
    DNS_NAME="$(printf '%s' "$STATUS_JSON" | jq -r '.Self.DNSName // empty' 2>/dev/null || true)"
elif command -v python3 >/dev/null 2>&1; then
    DNS_NAME="$(printf '%s' "$STATUS_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("Self", {}).get("DNSName", ""))' 2>/dev/null || true)"
else
    DNS_NAME="$(printf '%s' "$STATUS_JSON" | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
fi
[ -n "$DNS_NAME" ] || fail "Could not determine this machine's tailnet name from 'tailscale status --json'. Make sure Tailscale is running and signed in."

DNS_NAME="${DNS_NAME%.}"
URL="https://${DNS_NAME}"

echo
echo "Live sync server URL: $URL"
echo "Paste this URL into Khaoyu Settings > Account on this PC and each friend's PC."
echo "Friends must join your tailnet (Tailscale admin console > Users > Invite)."
echo "Then use Share in Khaoyu."
