---
"grok-bot-cli": minor
---

Improve diagnostics, error classification, delivery confirmation, and JSON consistency across `gbot`:

- `gbot doctor` and `inspectGrokBotGatewaySession` now report descriptor `path`, `version`, `entryCount`, `savedAtMs`/`savedAt`, classified missing/unusable `code` and `hint`, active auth source (`authSources`), `grokBotAppCredentials` status, and installed `appVersion` without exposing secrets.
- Gateway connection and HTTP failures now classify `descriptor-missing`, `descriptor-unsupported-version`, `descriptor-unusable`, `auth-failed`, `gateway-not-found` (404), `server-bot-unsupported` / `gateway-conflict` (409), `gateway-hibernated` (417), `gateway-rate-limited` (429), and `gateway-unavailable` (5xx) with actionable hints and preserve `status`/`verification` in `gbot send --json` failure documents.
- `sendPrompt` now polls `getAgentTranscriptTail` with bounded backoff to confirm `{ accepted: true }` acknowledgements by `clientNonce` (including `metadata.clientNonce`) without ever resending `sendPrompt`; `gbot send --verify` extends read-only thread confirmation to unconfirmed 200 and uncertain 5xx/transport failures, and human output now warns explicitly on `delivery: "unknown"`.
- `gbot thread --json` now consistently includes `cursor`, `entryCount`, and `gapReset` on initial reads (and `cursor`/`entryCount` on `--root` reads), matching `--after` and `gbot_thread`.
