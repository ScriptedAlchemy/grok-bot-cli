---
"grok-bot-cli": minor
---

Expand Grok Bot MCP tool surface and add bounded read-only `gbot wait`:

- Add `gbot_bots_list`, `gbot_doctor` (with optional read-only `probe`), and `gbot_wait` MCP tools (sharing core doctor and wait helpers with CLI).
- Align `gbot_send` (`clientNonce`, `replyTo`, `verify`) and `gbot_thread` (`root`, `beforeSeq`, `cursor` alias, `nextBeforeSeq`) parameters with the CLI.
- Add `gbot wait <target>` CLI command for read-only bounded polling of thread replies (supporting `--after`, `--client-nonce`, `--timeout-ms`, `--interval-ms`, `--limit`, `--full`, and consistent `--json` output, including pending approval detection).
