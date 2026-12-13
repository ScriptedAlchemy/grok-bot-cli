import { entryText, transcriptEntries } from "./transcript.js";

/** Strip CSI/OSC and other C0/C1 controls so thread fields cannot drive the terminal. */
function stripTerminalControls(text) {
  return String(text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b./g, "")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "");
}

/** Strip terminal escape/control sequences while preserving newlines and tabs for multiline bodies. */
function stripTerminalControlsMultiline(text) {
  return String(text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b./g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
}

export function summarize(rec) {
  return {
    id: rec.id,
    name: rec.name,
    title: rec.title || undefined,
    description: rec.description || undefined,
    avatarShape: rec.avatarShape || undefined,
    avatarColor: rec.avatarColor || undefined,
    ...(rec.notifyOnAgentUpdates !== undefined ? { notifyOnAgentUpdates: rec.notifyOnAgentUpdates } : {}),
    ...(rec.hiddenFromSidebar !== undefined ? { hiddenFromSidebar: rec.hiddenFromSidebar } : {}),
    ...(rec.harness ? { harness: rec.harness } : {}),
    kind: rec.isGroup ? "group" : "bot",
    members: rec.isGroup ? rec.memberIds : undefined,
  };
}

export function formatRecord(rec, all) {
  const kind = rec.isGroup ? "group" : "bot";
  const members = rec.isGroup
    ? rec.memberIds.map((id) => {
        const m = all.find((r) => r.id === id);
        return m ? stripTerminalControls(m.name) + " (" + stripTerminalControls(id) + ")" : stripTerminalControls(id);
      }).join(", ")
    : "";
  const title = rec.title ? " - " + stripTerminalControls(rec.title) : "";
  const desc = rec.description ? "\n    " + stripTerminalControlsMultiline(rec.description) : "";
  const avatar = rec.avatarShape || rec.avatarColor
    ? "\n    avatar: " + [rec.avatarShape, rec.avatarColor].filter(Boolean).map(stripTerminalControls).join(" ")
    : "";
  const settings = [];
  if (rec.harness) settings.push("harness " + stripTerminalControls(rec.harness));
  if (rec.notifyOnAgentUpdates !== undefined) settings.push("notify " + (rec.notifyOnAgentUpdates ? "on" : "off"));
  if (rec.hiddenFromSidebar !== undefined) settings.push("hidden " + (rec.hiddenFromSidebar ? "on" : "off"));
  const settingsLine = settings.length ? "\n    " + settings.join(", ") : "";
  const extra = rec.isGroup ? "\n    members (" + rec.memberIds.length + "): " + (members || "(none)") : "";
  return kind + "  " + stripTerminalControls(rec.name) + title + "\n    " + stripTerminalControls(rec.id) + desc + avatar + settingsLine + extra;
}

export function formatTranscript(out, { full = false } = {}) {
  const rec = out.target;
  const payload = out.transcript || out.thread || {};
  const entries = transcriptEntries(payload);
  const header = (rec.isGroup ? "group" : "bot") + "  " + stripTerminalControls(rec.name) + "\n    " + stripTerminalControls(rec.id);
  if (!Array.isArray(entries) || entries.length === 0) {
    return header + "\n    (no messages)";
  }
  const lines = [header, ""];
  for (const e of entries) {
    const role = stripTerminalControls(e.role || e.kind || e.sender || e.type || "msg");
    const text = stripTerminalControlsMultiline(entryText(e));
    const id = e.id ? stripTerminalControls(e.id) : "";
    lines.push("[" + role + (id ? " " + id : "") + "] " + (full ? text : truncateCliText(text)));
  }
  return lines.join("\n");
}

export function formatTranscriptMarkdown(out) {
  const rec = out.target;
  const entries = Array.isArray(out.entries) ? out.entries : transcriptEntries(out.transcript || out.thread || {});
  const kind = rec.isGroup ? "group" : "bot";
  const lines = [
    `# ${stripTerminalControls(rec.name)} (${kind}: ${stripTerminalControls(rec.id)})`,
    "",
  ];
  if (entries.length === 0) {
    lines.push("_(no messages)_");
    return lines.join("\n");
  }
  for (const e of entries) {
    const role = stripTerminalControls(e.role || e.kind || e.sender || e.type || "message");
    const id = e.id ? ` \`${stripTerminalControls(e.id)}\`` : "";
    const ts = typeof e.timestampMs === "number" && Number.isFinite(e.timestampMs)
      ? ` — ${new Date(e.timestampMs).toISOString()}`
      : "";
    const body = stripTerminalControlsMultiline(entryText(e));
    lines.push(`### ${role}${id}${ts}`, "", body || "_(empty)_", "");
  }
  return lines.join("\n").trimEnd();
}

function truncateCliText(text, max = 400) {
  if (text.length <= max) return text;
  return text.slice(0, max) + "… [+" + (text.length - max) + " chars; --full or --json for complete text]";
}

export function formatCodexStatus(s) {
  const lines = ["socket: " + s.socketPath + " (" + s.socketState + ")"];
  if (s.desktopShimConfigured) lines.push("desktop shim: configured (managed attachment unverified)");
  if (!s.reachable) return lines.concat("reachable: no (" + s.mode + ")", s.message).join("\n");
  if (s.mode !== "daemon") {
    return lines.concat("reachable: yes, but unusable (" + s.mode + ")", s.message).join("\n");
  }
  lines.push("reachable: yes (daemon)");
  const cli = s.cliVersion ?? (s.cliVersionProbe === "ok" ? "unknown" : "unknown, probe " + s.cliVersionProbe);
  lines.push(
    "daemon version: " + (s.daemonVersion ?? "unknown")
      + "  cli version: " + cli
      + "  pinned schema: " + s.pinnedVersion + " (" + s.schema.compatibility + ")",
  );
  lines.push(s.desktopAttached === "private-stdio"
    ? "desktop attached: private-stdio (Desktop-bundled app-server process observed; managed attachment unverified)"
    : "desktop attached: unknown (not observable from the socket)");
  if (s.versionMismatch) {
    lines.push("warning: daemon and CLI versions differ; `codex app-server daemon restart` picks up the installed CLI");
  }
  return lines.join("\n");
}

export function formatCodexQueue({ threadId, queued }) {
  if (queued.length === 0) return "No queued submissions on Codex thread " + threadId + ".";
  return queued
    .map((q) => q.id + "  " + (q.clientUserMessageId ?? "") + "\n    " + stripTerminalControls(q.text).replace(/\s+/g, " ").slice(0, 200))
    .join("\n\n");
}

export function formatCodexThread(t) {
  const title = t.name ? " - " + stripTerminalControls(t.name) : "";
  const preview = t.preview
    ? "\n    " + stripTerminalControls(String(t.preview).replace(/\s+/g, " ")).slice(0, 200)
    : "";
  const at = typeof t.updatedAt === "number" && Number.isFinite(t.updatedAt)
    ? new Date((t.updatedAt > 1e11 ? t.updatedAt : t.updatedAt * 1000)).toISOString().replace(/\.\d{3}Z$/, "Z")
    : "";
  return stripTerminalControls(t.id) + "  " + stripTerminalControls(t.status) + title
    + "\n    " + stripTerminalControls(t.cwd ?? "") + (at ? "  (updated " + at + ")" : "") + preview;
}

/** Shell-safe single-quoting for copy-pasteable export lines (spaces, quotes, $). */
function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function formatDesktopShimStatus(s) {
  const mark = (ok) => (ok ? "yes" : "no");
  const cliLine = s.platform === "darwin"
    ? "CODEX_CLI_PATH: GUI domain " + (s.guiCliPath ?? "(unset)") + " / this shell " + (s.cliPath ?? "(unset)")
      + (s.wrapperPointsAtShim ? " (Desktop-facing value points at shim)" : "")
    : "CODEX_CLI_PATH: " + (s.cliPath ?? "(unset)") + (s.wrapperPointsAtShim ? " (points at shim)" : "");
  const lines = [
    "wrapper: " + s.wrapperPath + " (" + (s.wrapperExecutable ? "executable" : s.wrapperPresent ? "present, not executable" : "absent") + ")",
    "bridge: " + s.bridgePath + " (" + mark(s.bridgePresent) + ")",
    "login env: " + s.envScriptPath + " (" + mark(s.envScriptPresent) + ")",
    s.platform === "darwin"
      ? "LaunchAgent: " + s.plistPath + " (" + mark(s.plistPresent) + ")"
      : "LaunchAgent: n/a (macOS-only)",
    cliLine,
    "daemon socket: " + s.socketPath + " (" + s.socketState + ", from " + (s.socketSource ?? "CODEX_HOME") + ")",
  ];
  if (!s.installed) {
    lines.push("shim: not installed — run `gbot codex desktop-shim install` (Desktop keeps stock behavior until then)");
  } else if (!s.wrapperPointsAtShim) {
    lines.push(
      s.platform === "darwin"
        ? "shim: installed but CODEX_CLI_PATH does not point at it — reinstall or relaunch ChatGPT.app after login"
        : "shim: installed but CODEX_CLI_PATH does not point at it — export CODEX_CLI_PATH=" + shellQuote(s.wrapperPath),
    );
  } else {
    lines.push("shim: active — Desktop app-server spawns bridge onto the managed daemon");
  }
  for (const warning of s.warnings ?? []) lines.push("warning: " + String(warning));
  return lines.join("\n");
}

const DELIVERY_HINTS = {
  busy: "The thread is mid-turn. Wait for it to go idle, or send with --when-busy steer (managed --reply-to-grok sends steer an active turn by default).",
  "thread-error": "Codex reports the thread in systemError. That is usually the Codex daemon failing (e.g. out of file descriptors: `gbot codex status`, then `codex app-server daemon restart` when no turn is running) or a broken rollout file; the thread needs a healthy daemon or to be opened in a Codex client.",
  "unknown-status": "This gbot does not know the thread status the daemon reported; upgrade gbot or check `gbot codex list-threads`.",
  "experimental-disabled": "--when-busy queue needs GROK_BOT_CODEX_EXPERIMENTAL=1 on a daemon with the experimental queue API; otherwise wait for idle or use --when-busy steer.",
  "submission-rejected": "The Codex daemon refused the message; see the detail text.",
  transport: "The connection to the Codex daemon dropped; delivery is unknown. Check the thread before resending.",
};

/** One honest line for a send receipt: acceptance, rejection reason + daemon detail + next step. */
export function describeDelivery(out, { managed = false } = {}) {
  const delivery = String(out?.delivery ?? "unknown");
  if (delivery === "rejected") {
    const reason = typeof out.reason === "string" && out.reason ? out.reason : "rejected";
    const detail = typeof out.detail === "string" && out.detail ? out.detail : typeof out.error === "string" ? out.error : "";
    const hint = DELIVERY_HINTS[reason] ?? "";
    return `Delivery rejected (${stripTerminalControls(reason)})${detail ? `: ${stripTerminalControls(detail)}` : ""}${hint ? `\n${hint}` : ""}`;
  }
  if (managed) return `Delivery ${delivery}; terminal answer returns to Grok automatically. If the turn fails, the failure text (including the Codex error) is sent back instead of a final answer.`;
  return `Delivery ${delivery}`;
}
