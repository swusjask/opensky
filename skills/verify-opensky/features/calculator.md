# Calculator Arithmetic Smoke Test

## Sub-features
- Native AppKit app launch/focus (`Calculator.app`).
- Multi-button clicking (`7`, `+`, `8`, `=`) and reading the display result.

## How to reach it (user POV)
Open `Calculator.app` on macOS and press `7`, `+`, `8`, `=`.

## Driving it with OpenSky Local bridge
```sh
skills/verify-opensky/scripts/smoke-mac.sh run-step \
  --app "Calculator" \
  --prompt "In Calculator, click 7, +, 8, = and report the result"
```
Observable end state: `ok: true`, frontmost app is `Calculator`, and response `text` reports `15`.

## Gotchas
- If Calculator was previously holding a number, clear it first or include `"clear then click 7, +, 8, ="` in the prompt.
- Cold-launching Calculator can take >220ms; the caller harness refocuses `Calculator` before dispatching and retries once if `app_not_front` occurs.
