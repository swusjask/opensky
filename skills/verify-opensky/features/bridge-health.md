# Bridge Health & Authentication

## Sub-features
- Loopback-only HTTP server bound to `127.0.0.1:47831`.
- Constant-time bearer token check against `~/.config/opensky/bridge-token` (`0600`).
- Idle vs busy state reporting (`GET /health`) and clean cancellation (`POST /stop`).

## How to reach it (user POV)
Launch `/Applications/Opensky Local.app` on macOS. The bridge starts automatically on `127.0.0.1:47831` unless `OPENSKY_BRIDGE_DISABLED=1` is set.

## Driving it with OpenSky Local bridge
```sh
skills/verify-opensky/scripts/smoke-mac.sh doctor
```
Observable end state: HTTP `200` with `{"ok":true,"busy":false,"version":"0.9.17"}`. A missing or wrong bearer token must return HTTP `401`.

## Gotchas
- Never print `~/.config/opensky/bridge-token` to stdout or logs.
- If `busy: true`, refuse to start a new verification pass until the active run completes or is stopped via `POST /stop`.
