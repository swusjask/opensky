# Discord Server & Channel Navigation

## Sub-features
- Electron/Chromium accessibility wakeup (`AXManualAccessibility` + `AXEnhancedUserInterface`) on `Discord.app`.
- Server selection (for example `Neptunus`) and channel selection (`aqua`).
- Atomic two-step caller-harness navigation with frontmost verification.

## How to reach it (user POV)
Bring `Discord.app` to the front, select the `Neptunus` server in the left rail (or Quick Switcher), and open the `aqua` channel.

## Driving it with OpenSky Local bridge
```sh
skills/verify-opensky/scripts/smoke-mac.sh run-step \
  --app "Discord" \
  --prompt "In Discord, switch to the Neptunus server"

skills/verify-opensky/scripts/smoke-mac.sh run-step \
  --app "Discord" \
  --prompt "In Discord, open the aqua channel and report what is visible"
```
Observable end state: `ok: true` on both steps, frontmost app is `Discord`, window title reflects `#aqua` / `Neptunus`, and response describes the visible channel content.

## Gotchas
- Keep server switch and channel switch as separate atomic steps so a transient Electron redraw or Quick Switcher focus change can be retried cleanly without repeating earlier steps.
- Discord animates presence dots and hover states; OpenSky's guard allows bounded re-observation on untouched clicks, and the caller harness refocuses `Discord` if a pause still occurs.
- Never send messages in Discord during verification.
