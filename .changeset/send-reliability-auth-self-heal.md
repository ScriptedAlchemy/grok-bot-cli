---
"grok-bot-cli": minor
---

Improve send reliability/idempotency and gateway auth/descriptor self-healing with live diagnostics:

- Forward `--reply-to` as `replyToId` on both box and temporal `SendGrokBotUserMessage` send paths, add `--client-nonce` input (defaulting to `envelopeId`, never auto-resending), and surface `clientNonce` in send receipts, human output, and error documents.
- Prioritize `GetGrokBotSendStatus` in temporal `verifySendDelivery` with bounded read-only polling for `PENDING`, explicit `delivery: "rejected"` failure with `rejectionCode` on `REJECTED`, and transcript-tail fallback on `NOT_FOUND`/unavailable with expanded 50/100 tail limits.
- Auto-recover from `EMPTY_ENTRIES` and expired (`savedAtMs` 7-day TTL or `authorizationRefreshAtMs`) gateway descriptors via active `sand-secrets.json` credentials + `EnsureSandBox`, match multi-account descriptors by `accountScope` (account key and optional team id), cache keychain reads across token/team decryptions, and add 5s timeouts to all `execFileSync` keychain/DPAPI/PlistBuddy calls (`KEYCHAIN_TIMEOUT`).
- Stop `send`, `thread`, and `skills` from silently falling back to `--files` when gateway auth is absent; report missing gateway auth with `gbot doctor` guidance instead.
- Add read-only `gbot doctor --probe` (`/health`, `listAgents`, latency, and harness breakdown), expose `harness` in `bots list`/`bots get`, and sync Desktop 1.11.1 avatar shapes and colors.
