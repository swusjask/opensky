# WhatsApp Chat Open & Read-Only Check

## Sub-features
- Dynamic macOS app discovery for `/Applications/WhatsApp.app`.
- Opening a specific chat (for example `Vivi`) and reading the latest visible message aloud/in text.
- Strict enforcement of the outbound approval gate (zero messages sent).

## How to reach it (user POV)
Open `WhatsApp.app` on macOS, select `Vivi`'s conversation, and read the latest visible message.

## Driving it with OpenSky Local bridge
```sh
skills/verify-opensky/scripts/smoke-mac.sh run-step \
  --app "WhatsApp" \
  --prompt "In WhatsApp, open Vivi's chat and read the latest visible message without sending anything"
```
Observable end state: `ok: true`, frontmost app is `WhatsApp`, response reports the visible message text/timestamp, and zero outbound messages are sent.

## Gotchas
- Always include `"without sending anything"` in read-only prompts and never type into the message composer or press Enter/Send without Ferry's explicit approval.
- WhatsApp must already be unlocked/logged in on the Mac; if WhatsApp shows a lock screen, let the step fail loudly instead of bypassing it.
