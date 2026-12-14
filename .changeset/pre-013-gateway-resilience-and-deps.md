---
"grok-bot-cli": minor
---

Harden gateway routing, fallback handling, error diagnostics, and release tooling before 0.13.0:

- Map `EnsureSandBox` `gatewayPortToken` (and `gateway_port_token` / `anyrunPortToken` / `anyrun_port_token` aliases) to the `x-anyrun-port-token` request header while merging with `gatewayHeaders` and `x-anyrun-network-token`, and expand `redactSecrets` to redact port/network token fields and headers.
- Raise the response size cap for `listAgents` alone to 32 MiB (`LIST_AGENTS_MAX_RESPONSE_BYTES`) while keeping the 2 MiB cap for all other gateway endpoints, and prevent explicit `GROK_BOT_GATEWAY_URL` + `GROK_BOT_GATEWAY_TOKEN` overrides from borrowing `CURSOR_ACCESS_TOKEN`.
- Fall back to `SendGrokBotUserMessage` with the same `clientNonce` when a non-temporal/unmarked bot receives an explicit HTTP 502 sandbox session refusal (`Sand box session is not permitted` / `Sandbox session may not make this request`), while keeping generic 5xx failures as `delivery: "unknown"` with no automatic resend; reconnect read-only gateway calls once via `EnsureSandBox` on HTTP 404 `pod_not_found`.
- Wrap `fetch failed` network errors across `EnsureSandBox`, `gatewayCall`, `backendCall`, and `probeGateway` to preserve `err.cause`, step name, host, `reason: "network-error"`, and redacted `causeSummary` while keeping `sendPrompt` transport errors as `delivery: "unknown"`.
- Upgrade `@changesets/cli` to `3.2.0`, update `actions/setup-node` workflow digests to `8fccf15`, and update `@types/node` (`26.6.12`) and `@types/react` (`19.3.3`) in `package-lock.json`.
