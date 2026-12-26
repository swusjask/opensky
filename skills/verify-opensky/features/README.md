# OpenSky Local Feature Verification Map

Living map of verified macOS user journeys for OpenSky Local (`http://127.0.0.1:47831`).

| Feature | File | End State |
| :--- | :--- | :--- |
| Localhost bridge health & auth | [bridge-health.md](bridge-health.md) | `GET /health` returns `200` with `ok: true`, `busy: false`, and valid auth |
| Calculator arithmetic | [calculator.md](calculator.md) | Calculator computes `7 + 8 =` and OpenSky reports `15` |
| Discord server & channel navigation | [discord-navigation.md](discord-navigation.md) | Discord displays the `Neptunus` server and `aqua` channel |
| WhatsApp chat open & read-only check | [whatsapp-readonly.md](whatsapp-readonly.md) | WhatsApp displays the target chat and OpenSky reads the latest message with zero outbound send |
