---
"grok-bot-cli": minor
---

Add thread pagination/export/cloud search, reuse relay gateway sessions, sanitize terminal output, and expand CLI route regression tests:

- Support backward history pagination (`--before-seq`, `--since`, `--until`, and `nextBeforeSeq` output) on `gbot thread` via `getAgentTranscriptTail` and `getAgentTranscriptPage`.
- Add `gbot export <target>` (markdown, json, jsonl, multi-page `beforeSeq` pagination with loop/dedup guards and optional `--out <path>`).
- Add `gbot search <query> [target]` routing through box `searchConversation` and backend `aiserver.v1.GrokBotService/SearchGrokBotTranscripts` (`MESSAGES`), including `continuation` and `nextBeforeSeq` pagination.
- Sanitize terminal escape/control sequences in `formatTranscript` and `formatRecord`, and remove redundant `listAgents` calls in `addGroupMember`/`removeGroupMember`.
- Reuse a cached gateway session in `src/core/relay/engine.js` (`createRelayGateway`), preserving in-memory `EnsureSandBox` route refreshes across ticks and invalidating on `gateway-descriptor.json` mtime changes or 401/403 auth errors.
- Add end-to-end CLI regression tests covering `bots/*`, `groups/*`, `skills/*`, `approvals/*`, `thread` pagination, `export`, `search`, and relay session reuse.
