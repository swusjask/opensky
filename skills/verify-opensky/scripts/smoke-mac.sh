#!/usr/bin/env bash
set -euo pipefail

BRIDGE_URL="${OPENSKY_BRIDGE_URL:-http://127.0.0.1:${OPENSKY_BRIDGE_PORT:-47831}}"
TOKEN_FILE="${OPENSKY_BRIDGE_TOKEN_FILE:-$HOME/.config/opensky/bridge-token}"
EVIDENCE_DIR="${OPENSKY_EVIDENCE_DIR:-/tmp/verify-opensky-$(date +%Y%m%d-%H%M%S)}"
MAX_RETRIES="${OPENSKY_MAX_RETRIES:-2}"
STEP_TIMEOUT_MS="${OPENSKY_STEP_TIMEOUT_MS:-90000}"

get_token() {
  if [[ -n "${OPENSKY_BRIDGE_TOKEN:-}" ]]; then
    printf '%s' "$OPENSKY_BRIDGE_TOKEN"
    return 0
  fi
  if [[ ! -r "$TOKEN_FILE" ]]; then
    echo "ERROR: Bridge token file not readable: $TOKEN_FILE" >&2
    return 1
  fi
  tr -d '\r\n' < "$TOKEN_FILE"
}

frontmost_info() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    printf '{"app":"non-macos","window":""}'
    return 0
  fi
  osascript <<'APPLESCRIPT' 2>/dev/null || printf '{"app":"unknown","window":""}'
tell application "System Events"
  set frontProc to first application process whose frontmost is true
  set appName to name of frontProc
  set winTitle to ""
  try
    set winTitle to name of front window of frontProc
  end try
end tell
do shell script "python3 -c 'import json,sys; print(json.dumps({\"app\":sys.argv[1],\"window\":sys.argv[2]}))' " & quoted form of appName & " " & quoted form of winTitle
APPLESCRIPT
}

refocus_app() {
  local app="$1"
  if [[ -n "$app" && "$(uname -s)" == "Darwin" ]]; then
    open -a "$app" || true
    sleep 0.8
  fi
}

bridge_stop() {
  local token
  token="$(get_token)"
  curl -sS --max-time 10 -X POST \
    -H "Authorization: Bearer $token" \
    "$BRIDGE_URL/stop" >/dev/null 2>&1 || true
}

cmd_doctor() {
  local token body code
  token="$(get_token)"
  body="$(curl -sS --max-time 10 -w '\n%{http_code}' \
    -H "Authorization: Bearer $token" \
    "$BRIDGE_URL/health")"
  code="${body##*$'\n'}"
  body="${body%$'\n'*}"
  if [[ "$code" != "200" ]]; then
    echo "DOCTOR FAIL: HTTP $code: $body" >&2
    return 1
  fi
  python3 -c '
import json, sys
d = json.loads(sys.argv[1])
if not d.get("ok"):
    sys.exit("DOCTOR FAIL: ok is not true")
if d.get("busy"):
    sys.exit("DOCTOR FAIL: OpenSky is busy; refuse to double-drive")
print(json.dumps(d))
' "$body"
}

cmd_run_step() {
  local app="" prompt="" out_file=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --app) app="$2"; shift 2 ;;
      --prompt) prompt="$2"; shift 2 ;;
      --out) out_file="$2"; shift 2 ;;
      *) echo "Unknown arg: $1" >&2; return 2 ;;
    esac
  done
  if [[ -z "$prompt" ]]; then
    echo "ERROR: --prompt is required" >&2
    return 2
  fi

  local token payload body code attempt=0 ok="false" reason="" front=""
  token="$(get_token)"
  payload="$(python3 -c 'import json,sys; print(json.dumps({"prompt":sys.argv[1],"wait":True,"timeoutMs":int(sys.argv[2])}))' "$prompt" "$STEP_TIMEOUT_MS")"

  while (( attempt <= MAX_RETRIES )); do
    if [[ -n "$app" ]]; then
      refocus_app "$app"
    fi
    body="$(curl -sS --max-time $(( STEP_TIMEOUT_MS / 1000 + 20 )) -w '\n%{http_code}' \
      -X POST \
      -H "Authorization: Bearer $token" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "$BRIDGE_URL/run")"
    code="${body##*$'\n'}"
    body="${body%$'\n'*}"
    front="$(frontmost_info)"

    eval "$(python3 -c '
import json, shlex, sys
try:
    d = json.loads(sys.argv[1])
except Exception:
    d = {"ok": False, "reason": "invalid_json"}
ok = "true" if d.get("ok") else "false"
reason = str(d.get("reason") or "")
text = str(d.get("text") or d.get("error") or "")
detail = d.get("detail") or {}
user_input = (detail.get("clicksDelta") or 0) > 0 or (detail.get("strokesDelta") or 0) > 0 or ("You took control" in text)
ut = "true" if user_input else "false"
print(f"ok={shlex.quote(ok)}")
print(f"reason={shlex.quote(reason)}")
print(f"user_takeover={shlex.quote(ut)}")
' "$body")"

    if [[ -n "$out_file" ]]; then
      python3 -c '
import json, sys
print(json.dumps({
  "attempt": int(sys.argv[1]),
  "httpStatus": int(sys.argv[2]),
  "expectedApp": sys.argv[3],
  "prompt": sys.argv[4],
  "response": json.loads(sys.argv[5]),
  "frontmostAfter": json.loads(sys.argv[6]),
}, indent=2))
' "$attempt" "$code" "$app" "$prompt" "$body" "$front" > "$out_file"
    fi

    if [[ "$code" == "200" && "$ok" == "true" ]]; then
      printf '%s\n' "$body"
      return 0
    fi
    if [[ "$user_takeover" == "true" ]]; then
      echo "ABORT: Genuine user takeover detected; stopping without retry." >&2
      return 1
    fi
    bridge_stop
    attempt=$(( attempt + 1 ))
    if (( attempt <= MAX_RETRIES )); then
      echo "RETRY $attempt/$MAX_RETRIES (reason=${reason:-http_$code})..." >&2
      sleep 0.5
    fi
  done

  echo "STEP FAILED after $((MAX_RETRIES + 1)) attempts: $body" >&2
  return 1
}

cmd_suite() {
  mkdir -p "$EVIDENCE_DIR"
  echo "Evidence directory: $EVIDENCE_DIR"
  cmd_doctor > "$EVIDENCE_DIR/00-doctor.json"

  cmd_run_step \
    --app "Calculator" \
    --prompt "In Calculator, click 7, +, 8, = and report the result" \
    --out "$EVIDENCE_DIR/01-calculator.json"

  cmd_run_step \
    --app "Discord" \
    --prompt "In Discord, switch to the Neptunus server" \
    --out "$EVIDENCE_DIR/02-discord-server.json"

  cmd_run_step \
    --app "Discord" \
    --prompt "In Discord, open the aqua channel and report what is visible" \
    --out "$EVIDENCE_DIR/03-discord-channel.json"

  cmd_run_step \
    --app "WhatsApp" \
    --prompt "In WhatsApp, open Vivi's chat and read the latest visible message without sending anything" \
    --out "$EVIDENCE_DIR/04-whatsapp-chat.json"

  python3 -c '
import json, sys
print(json.dumps({"ok": True, "evidenceDir": sys.argv[1]}, indent=2))
' "$EVIDENCE_DIR" > "$EVIDENCE_DIR/summary.json"
  cat "$EVIDENCE_DIR/summary.json"
}

case "${1:-}" in
  doctor) shift; cmd_doctor "$@" ;;
  run-step) shift; cmd_run_step "$@" ;;
  suite) shift; cmd_suite "$@" ;;
  *)
    echo "Usage: $0 {doctor|run-step --app <App> --prompt <text> [--out <file>]|suite}" >&2
    exit 2
    ;;
esac
