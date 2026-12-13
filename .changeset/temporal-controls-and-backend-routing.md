---
"grok-bot-cli": minor
---

Add Temporal backend routing for approvals/client-state settings/roster fallback and session controls:

- Route temporal bot approval resolutions (`ResolveGrokBotAutoReviewApproval`, `ResolveGrokBotLocalToolPermission`) and client-state settings (`SetGrokBotAgentClientState` for `notifyOnAgentUpdates` and `hiddenFromSidebar`) directly to `aiserver.v1.GrokBotService` (with HTTP 409 `server-bot-unsupported` fallback).
- Add `listServerAgents` (`ListGrokBotAgents`) and opt-in `fallbackToBackend` roster recovery when the box gateway is hibernated or unavailable.
- Add `gbot interrupt`, `gbot fresh`, and `gbot rollback` CLI commands and dual-routed gateway helpers (`interruptAgentRun`/`InterruptGrokBotAgentRun`, `startFreshConversation`/`StartFreshGrokBotConversation`, `rollBackConversation`/`RollBackGrokBotConversation`).
