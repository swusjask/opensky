---
name: verify-opensky
description: "Live end-to-end verification skill for OpenSky Local on macOS (127.0.0.1:47831 localhost bridge) covering health check, Calculator, Discord navigation, and read-only WhatsApp inspection."
---

# Verify OpenSky Local (macOS)

Verify the live OpenSky Local desktop app (`/Applications/Opensky Local.app`, bundle ID `com.swusjask.opensky`) over its bearer-authenticated localhost HTTP bridge (`http://127.0.0.1:47831`).

## Surface and Isolation
- **Primary surface:** macOS desktop GUI agent (`Opensky Local.app`) driven through `http://127.0.0.1:47831` (`GET /health`, `POST /run`, `POST /stop`).
- **Secondary surface:** Electron main-process bridge module (`app/bridge.js`) and macOS Accessibility + Quartz input drivers (`app/controls/mac.js`, `app/native.js`).
- **Isolation rule:** macOS has one active GUI session. Never double-drive OpenSky Local. Refuse to start a verification pass if `GET /health` reports `busy: true`.
- **Outbound safety gate:** Read and navigate freely. Never send messages, emails, or irreversible mutations during verification.

## Launch
Ensure `/Applications/Opensky Local.app` is running on the target Mac (signed with Ferry's Apple Development certificate; Accessibility and Screen Recording granted):

```sh
open -a "Opensky Local"
```

Readiness signal: `GET /health` returns HTTP `200` with `{"ok":true,"busy":false,"version":"0.9.17"}`.

## Health Check (Doctor)
Run this read-only check first before any GUI drive or whenever behavior looks wrong:

```sh
skills/verify-opensky/scripts/smoke-mac.sh doctor
```

Expected output: HTTP `200`, `ok: true`, `busy: false`, and a valid version string using `~/.config/opensky/bridge-token` (`0600`).

## Drive (Caller-Harness Pattern)
Reliability lives in the caller harness:
1. Run `doctor` first and abort if `busy: true`.
2. Decompose every journey into small atomic `POST /run` (`wait: true`) prompts.
3. Verify frontmost app and window title (`osascript` or `CGWindowListCopyWindowInfo`) after each step.
4. On a pause (`user_window_changed`, `unsettled_redraw_limit`, `app_not_front`) or wrong target, refocus the target app (`open -a "<App>" && sleep 0.8`) and retry up to 2 times.
5. Stop immediately if `Paused · You took control` or non-zero user input deltas (`clicksDelta > 0` / `strokesDelta > 0`) appear.

Run the full read-only smoke suite (health -> Calculator -> Discord -> WhatsApp):

```sh
skills/verify-opensky/scripts/smoke-mac.sh suite
```

Or run one atomic step with automatic refocus and retry:

```sh
skills/verify-opensky/scripts/smoke-mac.sh run-step \
  --app "Discord" \
  --prompt "Switch to the Neptunus server and open the aqua channel"
```

## Evidence
`smoke-mac.sh` writes durable JSON proof artifacts (health snapshot, per-step request/response bodies, frontmost app + window title checks, and exit status) to:

```text
/tmp/verify-opensky-<YYYYMMDD-HHMMSS>/
  00-doctor.json
  01-calculator.json
  02-discord-server.json
  03-discord-channel.json
  04-whatsapp-chat.json
  summary.json
```

Keep the evidence directory on disk after cleanup so results can be inspected.

## Cleanup
- If a step failed or timed out mid-run, call `POST /stop` so OpenSky returns to `busy: false`.
- Do **not** quit or kill `/Applications/Opensky Local.app` if it was already running before the test; only stop an instance started specifically by this test run.
- Delete temporary scratch files only; preserve `/tmp/verify-opensky-<timestamp>/`.

## Feature Map
See [features/README.md](features/README.md) for the living feature map covering:
- `features/bridge-health.md`
- `features/calculator.md`
- `features/discord-navigation.md`
- `features/whatsapp-readonly.md`

## Maintenance
Whenever bridge endpoints, macOS app discovery, Accessibility heuristics, or target app flows change, update the affected file under `skills/verify-opensky/features/` and re-run `skills/verify-opensky/scripts/smoke-mac.sh suite` on the Mac.
