import { randomUUID } from "node:crypto";
import { backendRpcHeaders, ensureSandboxHeaders, headersFromEnsureSandbox, headersFromEnv, mergeGatewayHeaders, normalizeHeaderMap, requestHeaders } from "./headers.js";
import {
  descriptorErrorHint,
  grokBotActiveAccountKey,
  hasGrokBotAppCredentials,
  hasGrokBotGatewaySession,
  loadGrokBotAppCredentials,
  loadGrokBotGatewaySession,
} from "./app-session.js";
import { AVATAR_COLORS, AVATAR_SHAPES, MAX_GROUP_MEMBERS } from "./store.js";
import { assertAllowedCredentialUrl, redactSecrets } from "./url-policy.js";
import { grokApproval, grokApprovalResponseSchema } from "./grok-approvals.js";
import { sourceEntryId } from "./transcript.js";

export class GatewayError extends Error {
  constructor(message, { status, method, code, reason, hint, delivery, cause, causeSummary } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "GatewayError";
    this.status = status;
    this.method = method;
    if (code !== undefined) this.code = code;
    if (reason !== undefined) this.reason = reason;
    if (hint !== undefined) this.hint = hint;
    if (delivery !== undefined) this.delivery = delivery;
    if (causeSummary !== undefined) this.causeSummary = causeSummary;
  }
}

function isHibernatedResponse(status, headers) {
  return (
    status === 417 &&
    headers?.get?.("x-anyrun-error-source") === "anyrun-proxy" &&
    headers?.get?.("x-anyrun-failure-reason") === "pod_hibernated"
  );
}

function isPodNotFoundResponse(status, headers) {
  if (status !== 404) return false;
  if (headers?.get?.("x-anyrun-failure-reason") !== "pod_not_found") return false;
  const source = headers?.get?.("x-anyrun-error-source");
  return !source || source === "anyrun-proxy";
}

function isReconnectableResponse(status, headers) {
  return isHibernatedResponse(status, headers) || isPodNotFoundResponse(status, headers);
}

const SAND_SEND_REFUSED_RE = /Sand ?box session (?:is not permitted|may not make this request)/i;

function extractCauseSummary(error) {
  const parts = [];
  let cur = error?.cause;
  const seen = new Set();
  while (cur && typeof cur === "object" && !seen.has(cur) && parts.length < 3) {
    seen.add(cur);
    const code = typeof cur.code === "string" && cur.code.trim() ? cur.code.trim() : "";
    const msg = typeof cur.message === "string" && cur.message.trim() ? cur.message.trim() : "";
    if (code && msg && !msg.includes(code)) {
      parts.push(`${code}: ${msg}`);
    } else if (code || msg) {
      parts.push(code || msg);
    } else if (Array.isArray(cur.errors) && cur.errors.length > 0) {
      const inner = cur.errors
        .slice(0, 2)
        .map((e) => (e && typeof e === "object"
          ? (e.code && e.message && !String(e.message).includes(String(e.code)) ? `${e.code}: ${e.message}` : e.code || e.message || "")
          : String(e)))
        .filter(Boolean)
        .join("; ");
      if (inner) parts.push(inner);
    }
    cur = cur.cause;
  }
  return parts.length ? redactSecrets(parts.join(" -> ").slice(0, 300)) : "";
}

function extractCauseCode(error) {
  let cur = error?.cause;
  const seen = new Set();
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (typeof cur.code === "string" && cur.code.trim()) return cur.code.trim();
    if (Array.isArray(cur.errors)) {
      for (const e of cur.errors) {
        if (e && typeof e === "object" && typeof e.code === "string" && e.code.trim()) {
          return e.code.trim();
        }
      }
    }
    cur = cur.cause;
  }
  return undefined;
}

function safeHostLabel(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return u.host || u.hostname || "";
  } catch {
    return "";
  }
}

function wrapFetchError(method, url, error) {
  if (
    error instanceof GatewayError ||
    error instanceof DOMException ||
    error?.name === "AbortError" ||
    error?.name === "TimeoutError"
  ) {
    return error;
  }
  const baseMsg = redactSecrets(error instanceof Error ? error.message : String(error));
  const host = redactSecrets(safeHostLabel(url));
  const causeSummary = extractCauseSummary(error);
  const causeCode = extractCauseCode(error);
  const target = host ? `${method} (${host})` : method;
  const detail = causeSummary ? `${baseMsg} (${causeSummary})` : baseMsg;
  const hint = causeSummary
    ? `Network error during ${method} (${causeSummary}). Check connectivity, proxy/TLS settings, and run \`gbot doctor --probe\`.`
    : `Network error during ${method}. Check connectivity, proxy/TLS settings, and run \`gbot doctor --probe\`.`;
  return new GatewayError(`${target} failed: ${detail}`, {
    method,
    code: causeCode,
    reason: "network-error",
    hint,
    cause: error?.cause ?? error,
    ...(causeSummary ? { causeSummary } : {}),
  });
}

function classifyHttpFailure(method, status, headers, detail = "") {
  if (isHibernatedResponse(status, headers)) {
    return {
      reason: "gateway-hibernated",
      hint: "The Grok Bot box is hibernated. Open Grok Bot desktop to wake the box, or check `gbot doctor` for active account credentials. Do not blindly resend a message before checking the thread.",
    };
  }
  if (status === 401 || status === 403) {
    return {
      reason: "auth-failed",
      hint: "Gateway credentials were rejected or expired. Re-sign in to Grok Bot desktop (or refresh CURSOR_ACCESS_TOKEN / GROK_BOT_GATEWAY_TOKEN) and run `gbot doctor`.",
    };
  }
  if (status === 404) {
    return {
      reason: "gateway-not-found",
      hint: method === "EnsureSandBox"
        ? "Backend EnsureSandBox endpoint returned 404. Check CURSOR_API_BASE_URL and the installed Grok Bot app version (`gbot doctor`)."
        : "Gateway endpoint returned 404 (often caused by a stale cached gateway route after the Grok Bot box slept or restarted). Open Grok Bot desktop to refresh gateway-descriptor.json, or run `gbot doctor`.",
    };
  }
  if (status === 409) {
    if (/runs on the server|update the app|version of the app/i.test(String(detail ?? ""))) {
      return {
        reason: "server-bot-unsupported",
        hint: "This bot runs on the server and cannot be messaged via the box gateway (message was not delivered; do not resend). Sign in to Grok Bot desktop (active sand-secrets.json) or set CURSOR_ACCESS_TOKEN for SendGrokBotUserMessage, or update the Grok Bot desktop app and reconnect.",
      };
    }
    return {
      reason: "gateway-conflict",
      hint: "Gateway rejected the request with HTTP 409 Conflict (message was not delivered; inspect the error detail before retrying).",
    };
  }
  if (status === 429) {
    return {
      reason: "gateway-rate-limited",
      hint: "Gateway rate-limited the request. Wait briefly before retrying.",
    };
  }
  if (status === 502 && SAND_SEND_REFUSED_RE.test(String(detail ?? ""))) {
    return {
      reason: "sand-send-refused",
      delivery: "rejected",
      hint: "The box gateway refused this sandbox session request (message was not delivered; do not resend). Sign in to Grok Bot desktop (active sand-secrets.json) or set CURSOR_ACCESS_TOKEN for SendGrokBotUserMessage.",
    };
  }
  if (status >= 500) {
    return {
      reason: "gateway-unavailable",
      hint: "Gateway returned a server error. Check Grok Bot box status and `gbot doctor`; if this happened while sending, check the thread before resending.",
    };
  }
  return {};
}

const RECOVERABLE_DESCRIPTOR_CODES = new Set(["EMPTY_ENTRIES", "EXPIRED_DESCRIPTOR"]);

function classifySessionError(error) {
  const code = error && typeof error === "object" && typeof error.code === "string"
    ? error.code
    : "UNUSABLE_SESSION";
  const reason = code === "UNSUPPORTED_VERSION"
    ? "descriptor-unsupported-version"
    : code === "EXPIRED_DESCRIPTOR"
      ? "descriptor-expired"
      : code === "KEYCHAIN_TIMEOUT"
        ? "keychain-timeout"
        : "descriptor-unusable";
  const versionMatch = error instanceof Error ? /version\s+(\d+)/i.exec(error.message) : null;
  const hint = descriptorErrorHint(code, versionMatch ? Number(versionMatch[1]) : undefined);
  return { code, reason, hint };
}

// ponytail: fixed 30 s deadline and buffered byte cap; upgrade path is per-method budgets plus streaming reads.
const GATEWAY_TIMEOUT_MS = 30000;
export const GATEWAY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const LIST_AGENTS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const READ_ONLY_METHODS = new Set([
  "listAgents",
  "getAgentWorkflows",
  "getAgentTranscriptTail",
  "getAgentTranscriptPage",
  "getAgentThread",
  "searchConversation",
]);
const reconnectStates = new WeakMap();

function assertGatewayActive(signal) {
  if (signal?.aborted) {
    const error = new GatewayError("Gateway submission cancelled before transmission");
    error.delivery = "rejected";
    error.reason = "cancelled";
    throw error;
  }
}

function gatewayDeadline(signal) {
  const timeout = AbortSignal.timeout(GATEWAY_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function backendBase() {
  return (
    process.env.CURSOR_API_BASE_URL ||
    "https://api2.cursor.sh"
  ).replace(/\/$/, "");
}

function accessTokenFromEnv() {
  return (process.env.CURSOR_ACCESS_TOKEN || "").trim();
}

function gatewayTokenFromEnv() {
  return (process.env.GROK_BOT_GATEWAY_TOKEN || "").trim();
}

function hasGatewayOverrideEnv() {
  return Boolean((process.env.GROK_BOT_GATEWAY_URL || "").trim() && gatewayTokenFromEnv());
}

function gatewayOverride() {
  const token = gatewayTokenFromEnv();
  const url = (process.env.GROK_BOT_GATEWAY_URL || "").trim();
  if (url && token) {
    return {
      gatewayUrl: assertAllowedCredentialUrl(url.replace(/\/$/, ""), { kind: "gateway" }),
      gatewayToken: token,
      gatewayHeaders: headersFromEnv(),
    };
  }
  return null;
}

function sessionFromApp(options) {
  let loaded;
  try {
    loaded = loadGrokBotGatewaySession(options);
  } catch (error) {
    // Descriptor present but unusable (e.g. Windows Local State missing). Fall
    // through to CURSOR_ACCESS_TOKEN → EnsureSandBox when that token is set.
    if (accessTokenFromEnv()) return null;
    // Empty (box slept) or expired (savedAtMs TTL / authorizationRefreshAtMs) descriptors
    // can recover automatically via active sand-secrets.json credentials → EnsureSandBox.
    if (
      error &&
      typeof error === "object" &&
      typeof error.code === "string" &&
      RECOVERABLE_DESCRIPTOR_CODES.has(error.code) &&
      hasGrokBotAppCredentials(options)
    ) {
      return null;
    }
    if (error instanceof Error) {
      const classified = classifySessionError(error);
      throw new GatewayError(`${error.message} — ${classified.hint}`, classified);
    }
    throw error;
  }
  if (!loaded) return null;
  return {
    gatewayUrl: assertAllowedCredentialUrl(loaded.gatewayUrl, { kind: "gateway" }),
    gatewayToken: loaded.gatewayToken,
    gatewayHeaders: mergeGatewayHeaders(normalizeHeaderMap(loaded.headers), headersFromEnv()),
  };
}

export function hasGatewayAuth() {
  return Boolean(gatewayOverride() || accessTokenFromEnv() || hasGrokBotGatewaySession() || hasGrokBotAppCredentials());
}

async function readTextCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GatewayError("Gateway response too large (over " + maxBytes + " bytes)");
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength ?? value.length;
    if (bytes > maxBytes) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw new GatewayError("Gateway response too large (over " + maxBytes + " bytes)");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer ?? c, c.byteOffset ?? 0, c.byteLength ?? c.length))).toString("utf8");
}

async function readJson(res, maxBytes = GATEWAY_MAX_RESPONSE_BYTES) {
  const text = await readTextCapped(res, maxBytes);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function pick(obj, ...keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    if (obj[key] != null && obj[key] !== "") return obj[key];
  }
  return undefined;
}

async function ensureSandbox(accessToken, { signal, teamId } = {}) {
  assertGatewayActive(signal);
  const url = assertAllowedCredentialUrl(backendBase(), { kind: "backend" }) + "/aiserver.v1.GrokBotService/EnsureSandBox";
  let res, body;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: gatewayDeadline(signal),
      headers: { ...ensureSandboxHeaders(accessToken), ...(teamId === undefined ? {} : { "x-cursor-team-id": teamId }) },
      body: "{}",
    });
    body = await readJson(res);
  } catch (error) {
    assertGatewayActive(signal);
    throw wrapFetchError("EnsureSandBox", url, error);
  }
  assertGatewayActive(signal);
  if (!res.ok) {
    const detail = body.message || body.error || body.raw || res.statusText;
    const classified = classifyHttpFailure("EnsureSandBox", res.status, res.headers, detail);
    const suffix = classified.hint ? ` — ${classified.hint}` : "";
    throw new GatewayError(
      "EnsureSandBox failed: " + res.status + " " + redactSecrets(detail) + suffix,
      { status: res.status, method: "EnsureSandBox", ...classified },
    );
  }
  const gatewayUrl = pick(body, "gatewayUrl", "gateway_url");
  const gatewayToken = pick(body, "gatewayToken", "gateway_token");
  if (!gatewayUrl || !gatewayToken) {
    const hint = "EnsureSandBox did not return gateway credentials. Sign in to Grok Bot desktop or supply a valid user CURSOR_ACCESS_TOKEN (not a dashboard API key).";
    throw new GatewayError(
      "EnsureSandBox returned no gatewayUrl/gatewayToken. Auth may be a dashboard API key (those do not work).",
      { method: "EnsureSandBox", reason: "auth-failed", hint },
    );
  }
  return { gatewayUrl: assertAllowedCredentialUrl(String(gatewayUrl).replace(/\/$/, ""), { kind: "gateway" }), gatewayToken: String(gatewayToken), gatewayHeaders: mergeGatewayHeaders(headersFromEnsureSandbox(body), headersFromEnv()) };
}

export async function connectGateway({ signal, appSessionOptions } = {}) {
  assertGatewayActive(signal);
  const override = gatewayOverride();
  if (override) {
    reconnectStates.set(override, { override: true, generation: 0, pending: null });
    return override;
  }
  const fromApp = sessionFromApp(appSessionOptions);
  if (fromApp) {
    // Malformed account metadata disables reconnect, not the cached session.
    let accountKey = null;
    try { accountKey = grokBotActiveAccountKey(appSessionOptions); } catch { /* no safe reconnect identity */ }
    reconnectStates.set(fromApp, { accountKey, appSessionOptions, fromApp: true, generation: 0, pending: null });
    return fromApp;
  }
  const token = accessTokenFromEnv();
  if (!token) {
    const credentials = loadGrokBotAppCredentials(appSessionOptions);
    if (credentials) {
      const session = await ensureSandbox(credentials.accessToken, { signal, teamId: credentials.teamId });
      if (grokBotActiveAccountKey(appSessionOptions) !== credentials.accountKey) {
        throw new GatewayError("Grok Bot active account changed during reconnect; refreshed route discarded.");
      }
      assertGatewayActive(signal);
      reconnectStates.set(session, { accountKey: credentials.accountKey, appSessionOptions, generation: 0, pending: null });
      return session;
    }
    const hint = "Open Grok Bot desktop and sign in (or wake the box), or set CURSOR_ACCESS_TOKEN or GROK_BOT_GATEWAY_URL + GROK_BOT_GATEWAY_TOKEN. Run `gbot doctor` to inspect visible auth sources.";
    throw new GatewayError(
      "No Grok Bot gateway session or credentials found. Set CURSOR_ACCESS_TOKEN, or GROK_BOT_GATEWAY_URL + GROK_BOT_GATEWAY_TOKEN. Do not use a Cursor dashboard API key. — " + hint,
      { code: "MISSING_DESCRIPTOR", reason: "descriptor-missing", hint },
    );
  }
  const session = await ensureSandbox(token, { signal });
  reconnectStates.set(session, { accessToken: token, generation: 0, pending: null });
  return session;
}

async function refreshGateway(session, state, failedGeneration, signal) {
  assertGatewayActive(signal);
  if (state.generation !== failedGeneration) return;
  if (!state.pending) {
    const refresh = async () => {
      const credentials = state.accountKey
        ? loadGrokBotAppCredentials({ ...state.appSessionOptions, expectedAccountKey: state.accountKey })
        : { accessToken: state.accessToken };
      if (!credentials?.accessToken) {
        throw new GatewayError("No matching credentials available to reconnect the hibernated gateway.");
      }
      const fresh = await ensureSandbox(credentials.accessToken, { signal, teamId: credentials.teamId });
      if (state.accountKey && grokBotActiveAccountKey(state.appSessionOptions) !== state.accountKey) {
        throw new GatewayError("Grok Bot active account changed during reconnect; refreshed route discarded.");
      }
      assertGatewayActive(signal);
      Object.assign(session, fresh);
      state.generation++;
    };
    state.pending = refresh().finally(() => { state.pending = null; });
  }
  await state.pending;
  assertGatewayActive(signal);
}

async function gatewayCall(session, method, body = {}, { signal, reconnected = false, maxResponseBytes } = {}) {
  assertGatewayActive(signal);
  const base = assertAllowedCredentialUrl(session.gatewayUrl, { kind: "gateway" });
  const url = base + "/api/" + method;
  const maxBytes = maxResponseBytes ?? (method === "listAgents" ? LIST_AGENTS_MAX_RESPONSE_BYTES : GATEWAY_MAX_RESPONSE_BYTES);
  // Cancellation can abort read/auth preflights. Once a prompt request starts,
  // observe its actual receipt (or timeout) instead of losing certainty on stop.
  const prompt = method === "sendPrompt";
  const reconnectState = reconnectStates.get(session);
  const generation = reconnectState?.generation;
  const options = {
    method: "POST",
    redirect: "error",
    signal: gatewayDeadline(prompt ? undefined : signal),
    headers: requestHeaders(session),
    body: JSON.stringify(body),
  };
  assertGatewayActive(signal); // Final synchronous boundary before transmission.
  let res, data;
  try {
    res = await fetch(url, options);
    data = await readJson(res, maxBytes);
  } catch (error) {
    if (!prompt) assertGatewayActive(signal);
    throw wrapFetchError(method, url, error);
  }
  if (!prompt) assertGatewayActive(signal);
  if (!res.ok) {
    if (
      !reconnected && READ_ONLY_METHODS.has(method) &&
      reconnectState && (reconnectState.accountKey || reconnectState.accessToken) &&
      isReconnectableResponse(res.status, res.headers)
    ) {
      await refreshGateway(session, reconnectState, generation, signal);
      return gatewayCall(session, method, body, { signal, reconnected: true, maxResponseBytes });
    }
    const detail = data.message || data.error || data.raw || res.statusText;
    const classified = classifyHttpFailure(method, res.status, res.headers, detail);
    const suffix = classified.hint ? ` — ${classified.hint}` : "";
    throw new GatewayError(
      method + " failed: " + res.status + " " + redactSecrets(String(detail).slice(0, 300)) + suffix,
      { status: res.status, method, ...classified },
    );
  }
  return data;
}

function asRecord(agent) {
  if (!agent) return null;
  const id = agent.id || agent.agentId;
  const memberIds = agent.memberIds || agent.memberAgentIds || [];
  const notify = agent.notifyOnUpdatesEnabled ?? agent.notifyOnAgentUpdates;
  const hidden = agent.isHiddenFromSidebar ?? agent.hiddenFromSidebar;
  const harness = typeof agent.harness === "string" && agent.harness ? agent.harness : undefined;
  return {
    id,
    name: agent.name || "",
    title: agent.title || "",
    description: agent.description || "",
    avatarShape: agent.avatarShape || "",
    avatarColor: agent.avatarColor || "",
    ...(notify !== undefined ? { notifyOnAgentUpdates: Boolean(notify) } : {}),
    ...(hidden !== undefined ? { hiddenFromSidebar: Boolean(hidden) } : {}),
    ...(harness !== undefined ? { harness } : {}),
    isGroup: agent.isGroup === true || (agent.isGroup == null && Array.isArray(memberIds) && memberIds.length > 0),
    memberIds: Array.isArray(memberIds) ? memberIds : [],
  };
}

function assertAvatar(kind, value, allowed) {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "";
  if (!allowed.includes(trimmed)) {
    throw new GatewayError("Unknown avatar " + kind + " \"" + value + "\". Use: " + allowed.join(" "));
  }
  return trimmed;
}

function unwrapList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.agents)) return data.agents;
  if (data.agent) return [data.agent];
  return [];
}

function unwrapOne(data) {
  return asRecord(data.agent || data);
}

function asServerAgentRecord(agent) {
  if (!agent) return null;
  const id = agent.agentId || agent.agent_id || agent.id;
  const memberIds = agent.memberAgentIds || agent.member_agent_ids || agent.memberIds || [];
  const harness = typeof agent.harness === "string" && agent.harness ? agent.harness : undefined;
  const rawKind = agent.kind;
  const isRoom =
    rawKind === 2 ||
    rawKind === "2" ||
    rawKind === "ROOM" ||
    rawKind === "GROK_BOT_AGENT_KIND_ROOM";
  const isAgent =
    rawKind === 1 ||
    rawKind === "1" ||
    rawKind === "AGENT" ||
    rawKind === "GROK_BOT_AGENT_KIND_AGENT";
  return {
    id,
    name: agent.name || "",
    title: agent.title || "",
    description: agent.description || "",
    avatarShape: agent.avatarShape || agent.avatar_shape || "",
    avatarColor: agent.avatarColor || agent.avatar_color || "",
    ...(harness !== undefined ? { harness } : {}),
    isGroup: isRoom || (!isAgent && Array.isArray(memberIds) && memberIds.length > 0),
    memberIds: Array.isArray(memberIds) ? memberIds : [],
  };
}

const BACKEND_FALLBACK_REASONS = new Set(["gateway-hibernated", "gateway-not-found", "gateway-unavailable"]);

export async function listServerAgents(session, { signal, appSessionOptions } = {}) {
  const creds = resolveBackendCredentials(session, { appSessionOptions });
  if (!creds) {
    throw new GatewayError("Backend credentials unavailable for ListGrokBotAgents.", {
      method: "ListGrokBotAgents",
      reason: "auth-failed",
      hint: "Sign in to Grok Bot desktop (active sand-secrets.json) or set CURSOR_ACCESS_TOKEN.",
    });
  }
  const data = await backendCall(creds, "ListGrokBotAgents", { includeTeamAgents: true }, { signal });
  return unwrapList(data).map(asServerAgentRecord).filter((r) => r && r.id);
}

export async function listAgents(session, { signal, appSessionOptions, fallbackToBackend = false } = {}) {
  try {
    const data = await gatewayCall(session, "listAgents", {}, { signal });
    return unwrapList(data).map(asRecord).filter((r) => r && r.id);
  } catch (error) {
    if (
      fallbackToBackend &&
      error instanceof GatewayError &&
      BACKEND_FALLBACK_REASONS.has(error.reason)
    ) {
      const creds = resolveBackendCredentials(session, { appSessionOptions });
      if (creds) {
        return listServerAgents(session, { signal, appSessionOptions });
      }
    }
    throw error;
  }
}

function resolveFromList(records, ref) {
  const needle = String(ref).trim().toLowerCase();
  const byId = records.find((r) => r.id.toLowerCase() === needle);
  if (byId) return byId;
  const matches = records.filter((r) => r.name.toLowerCase() === needle || r.title.toLowerCase() === needle);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    throw new GatewayError("No bot or group named \"" + ref + "\"", {
      reason: "target-not-found",
      hint: "Run `gbot bots list` or `gbot groups list` to inspect available names and IDs.",
    });
  }
  throw new GatewayError("Ambiguous name \"" + ref + "\"", {
    reason: "target-ambiguous",
    hint: "Multiple targets match; pass the exact id from `gbot bots list` or `gbot groups list`.",
  });
}

export async function resolveRef(session, ref, { signal, appSessionOptions, fallbackToBackend = false } = {}) {
  return resolveFromList(await listAgents(session, { signal, appSessionOptions, fallbackToBackend }), ref);
}

export async function createAgent(session, input) {
  const data = await gatewayCall(session, "createAgent", {
    name: input.name,
    description: input.description || "",
    title: input.title || "",
    avatarShape: assertAvatar("shape", input.avatarShape, AVATAR_SHAPES),
    avatarColor: assertAvatar("color", input.avatarColor, AVATAR_COLORS),
    origin: "user",
  });
  return unwrapOne(data);
}

export async function updateAgent(session, ref, patch = {}, extra = {}) {
  const hasProfilePatch =
    patch.name !== undefined ||
    patch.description !== undefined ||
    patch.title !== undefined ||
    patch.avatarShape !== undefined ||
    patch.avatarColor !== undefined;
  const hasClientStatePatch =
    patch.notifyOnAgentUpdates !== undefined ||
    patch.hiddenFromSidebar !== undefined;
  const rec = await resolveRef(session, ref, {
    signal: extra.signal,
    appSessionOptions: extra.appSessionOptions,
    fallbackToBackend: !hasProfilePatch && hasClientStatePatch,
  });
  if (patch.name !== undefined && !String(patch.name).trim()) {
    throw new GatewayError("Name cannot be blank.");
  }
  if (hasProfilePatch || !hasClientStatePatch) {
    const profile = {
      name: patch.name !== undefined ? String(patch.name).trim() : rec.name,
      description: patch.description !== undefined ? String(patch.description) : rec.description,
    };
    if (patch.title !== undefined) profile.title = String(patch.title);
    if (patch.avatarShape !== undefined) profile.avatarShape = assertAvatar("shape", patch.avatarShape, AVATAR_SHAPES);
    if (patch.avatarColor !== undefined) profile.avatarColor = assertAvatar("color", patch.avatarColor, AVATAR_COLORS);
    await gatewayCall(session, "updateAgent", { id: rec.id, profile }, { signal: extra.signal });
  }
  let usedServerClientState = false;
  if (hasClientStatePatch) {
    const clientStatePayload = {
      agentId: rec.id,
      ...(patch.notifyOnAgentUpdates !== undefined
        ? { notifyOnUpdatesEnabled: Boolean(patch.notifyOnAgentUpdates) }
        : {}),
      ...(patch.hiddenFromSidebar !== undefined
        ? { hiddenFromSidebar: Boolean(patch.hiddenFromSidebar) }
        : {}),
    };
    const creds = resolveBackendCredentials(session, { appSessionOptions: extra.appSessionOptions });
    if (rec.harness === "temporal" && creds) {
      await backendCall(creds, "SetGrokBotAgentClientState", clientStatePayload, { signal: extra.signal });
      usedServerClientState = true;
    } else {
      try {
        if (patch.notifyOnAgentUpdates !== undefined) {
          await gatewayCall(session, "setAgentNotifyOnUpdates", { id: rec.id, isEnabled: Boolean(patch.notifyOnAgentUpdates) }, { signal: extra.signal });
        }
        if (patch.hiddenFromSidebar !== undefined) {
          await gatewayCall(session, "setAgentHiddenFromSidebar", { id: rec.id, isHidden: Boolean(patch.hiddenFromSidebar) }, { signal: extra.signal });
        }
      } catch (boxErr) {
        if (isServerBotBoxRejection(boxErr) && creds) {
          await backendCall(creds, "SetGrokBotAgentClientState", clientStatePayload, { signal: extra.signal });
          usedServerClientState = true;
        } else {
          throw boxErr;
        }
      }
    }
  }
  const fresh = (await listAgents(session, {
    signal: extra.signal,
    appSessionOptions: extra.appSessionOptions,
    fallbackToBackend: usedServerClientState,
  })).find((r) => r.id === rec.id);
  const merged = fresh || rec;
  if (usedServerClientState) {
    return {
      ...merged,
      ...(patch.notifyOnAgentUpdates !== undefined ? { notifyOnAgentUpdates: Boolean(patch.notifyOnAgentUpdates) } : {}),
      ...(patch.hiddenFromSidebar !== undefined ? { hiddenFromSidebar: Boolean(patch.hiddenFromSidebar) } : {}),
    };
  }
  return merged;
}

export async function deleteAgent(session, ref) {
  const rec = await resolveRef(session, ref);
  await gatewayCall(session, "deleteAgent", { id: rec.id });
  return rec;
}

// Grok Bot keeps one skill library per box. Every bot reads the same list, and the
// workflow RPCs take any bot id only to say whose automations ride along.
const SKILL_MAX_BODY_LENGTH = 100000;
const SKILL_SOURCES = { workflow: "your library", managed: "team-managed", plugin: "a plugin", automation: "a scheduled automation" };

function asSkill(skill) {
  return {
    id: String(skill.id),
    name: skill.name || "",
    description: skill.description || "",
    source: String(skill.source || "workflow"),
    ...(skill.sourceRef ? { sourceRef: String(skill.sourceRef) } : {}),
    ...(skill.pluginId ? { pluginId: String(skill.pluginId) } : {}),
  };
}

function asSkills(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.workflows) ? data.workflows : [];
  return list.filter((s) => s && s.id).map(asSkill);
}

async function anyBotId(session) {
  const bot = (await listAgents(session)).find((r) => !r.isGroup);
  if (!bot) throw new GatewayError("Skills need at least one bot. Run gbot bots create first.");
  return bot.id;
}

export async function listSkills(session) {
  return asSkills(await gatewayCall(session, "getAgentWorkflows", { id: await anyBotId(session) }));
}

export async function addSkill(session, markdown) {
  const text = String(markdown);
  if (!text.trim()) throw new GatewayError("Skill markdown is empty.");
  if (text.length > SKILL_MAX_BODY_LENGTH) {
    throw new GatewayError(`Skill markdown is ${text.length} characters. Grok Bot truncates bodies over ${SKILL_MAX_BODY_LENGTH}; shorten it.`);
  }
  const id = await anyBotId(session);
  let data;
  try {
    data = await gatewayCall(session, "importAgentWorkflowText", { id, markdown: text });
  } catch (error) {
    if (error instanceof GatewayError && /response too large/.test(error.message)) {
      throw new GatewayError("Grok Bot echoed a skill list too large to read; the import may still have landed. Run gbot skills list.");
    }
    throw error;
  }
  const imported = data.result?.imported?.[0];
  if (!imported) {
    const reason = data.result?.skipped?.[0]?.reason || "rejected";
    throw new GatewayError(`Grok Bot did not import the skill (${reason}). It needs a name, a non-empty body, and library room.`);
  }
  return asSkills(data).find((s) => s.id === String(imported.id)) ?? asSkill(imported);
}

export async function removeSkill(session, skillRef) {
  const id = await anyBotId(session);
  const skills = asSkills(await gatewayCall(session, "getAgentWorkflows", { id }));
  const needle = String(skillRef).trim().toLowerCase();
  const matches = skills.filter((s) => s.id.toLowerCase() === needle || s.name.toLowerCase() === needle);
  if (matches.length === 0) throw new GatewayError(`No skill "${skillRef}".`);
  if (matches.length > 1) throw new GatewayError(`Ambiguous skill name "${skillRef}". Use the id.`);
  if (matches[0].source !== "workflow") {
    const kind = SKILL_SOURCES[matches[0].source] || matches[0].source;
    throw new GatewayError(`"${matches[0].name}" is ${kind}, not a library skill. Manage it where it came from.`);
  }
  await gatewayCall(session, "deleteAgentWorkflow", { id, workflowId: matches[0].id });
  return matches[0];
}

function normalizeMemberIds(records, memberRefs) {
  const memberIds = new Set();
  for (const ref of memberRefs) {
    const rec = resolveFromList(records, ref);
    if (rec.isGroup) {
      throw new GatewayError(`Cannot add group "${rec.name}" as a member. Nested groups are not allowed.`);
    }
    memberIds.add(rec.id);
  }
  if (memberIds.size === 0) {
    throw new GatewayError("A group needs at least one existing member agent.");
  }
  if (memberIds.size > MAX_GROUP_MEMBERS) {
    throw new GatewayError(`A group can have at most ${MAX_GROUP_MEMBERS} members.`);
  }
  return [...memberIds];
}

export async function createGroup(session, input) {
  const records = await listAgents(session);
  const memberAgentIds = normalizeMemberIds(records, input.memberIds || []);
  const data = await gatewayCall(session, "createGroup", {
    name: input.name,
    description: input.description || "",
    memberAgentIds,
  });
  const rec = unwrapOne(data);
  const extras = {};
  if (input.title) extras.title = input.title;
  if (input.avatarShape) extras.avatarShape = input.avatarShape;
  if (input.avatarColor) extras.avatarColor = input.avatarColor;
  if (Object.keys(extras).length && rec?.id) return updateAgent(session, rec.id, extras);
  return rec;
}

async function applyGroupMembers(session, records, group, memberRefs) {
  const memberAgentIds = normalizeMemberIds(records, memberRefs);
  const data = await gatewayCall(session, "setGroupMembers", {
    id: group.id,
    memberAgentIds,
  });
  return unwrapOne(data) || { ...group, memberIds: memberAgentIds, isGroup: true };
}

export async function setGroupMembers(session, groupRef, memberRefs) {
  const records = await listAgents(session);
  const group = resolveFromList(records, groupRef);
  if (!group.isGroup) throw new GatewayError(`"${group.name}" is a bot, not a group.`);
  return applyGroupMembers(session, records, group, memberRefs);
}

export async function addGroupMember(session, groupRef, memberRef) {
  const records = await listAgents(session);
  const group = resolveFromList(records, groupRef);
  if (!group.isGroup) throw new GatewayError(`"${group.name}" is a bot, not a group.`);
  const member = resolveFromList(records, memberRef);
  const next = [...new Set([...group.memberIds, member.id])];
  return applyGroupMembers(session, records, group, next);
}

export async function removeGroupMember(session, groupRef, memberRef) {
  const records = await listAgents(session);
  const group = resolveFromList(records, groupRef);
  if (!group.isGroup) throw new GatewayError(`"${group.name}" is a bot, not a group.`);
  const member = resolveFromList(records, memberRef);
  const next = group.memberIds.filter((id) => id !== member.id);
  return applyGroupMembers(session, records, group, next);
}

const SERVER_USER_MESSAGE_DELIVERIES = new Map([
  [1, "ACCEPTED_BOX"],
  ["1", "ACCEPTED_BOX"],
  ["ACCEPTED_BOX", "ACCEPTED_BOX"],
  ["GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_BOX", "ACCEPTED_BOX"],
  [2, "ACCEPTED_TEMPORAL"],
  ["2", "ACCEPTED_TEMPORAL"],
  ["ACCEPTED_TEMPORAL", "ACCEPTED_TEMPORAL"],
  ["GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL", "ACCEPTED_TEMPORAL"],
  [3, "DUPLICATE"],
  ["3", "DUPLICATE"],
  ["DUPLICATE", "DUPLICATE"],
  ["GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE", "DUPLICATE"],
  [4, "REFUSED"],
  ["4", "REFUSED"],
  ["REFUSED", "REFUSED"],
  ["GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED", "REFUSED"],
]);

const SERVER_SEND_STATUSES = new Map([
  [1, "not-found"],
  ["1", "not-found"],
  ["NOT_FOUND", "not-found"],
  ["GROK_BOT_SEND_STATUS_NOT_FOUND", "not-found"],
  [2, "accepted"],
  ["2", "accepted"],
  ["ACCEPTED", "accepted"],
  ["GROK_BOT_SEND_STATUS_ACCEPTED", "accepted"],
  [3, "rejected"],
  ["3", "rejected"],
  ["REJECTED", "rejected"],
  ["GROK_BOT_SEND_STATUS_REJECTED", "rejected"],
  [4, "pending"],
  ["4", "pending"],
  ["PENDING", "pending"],
  ["GROK_BOT_SEND_STATUS_PENDING", "pending"],
]);

function normalizeUserMessageDelivery(raw) {
  if (raw == null) return "UNSPECIFIED";
  const key = typeof raw === "string" ? raw.trim().toUpperCase() : raw;
  return SERVER_USER_MESSAGE_DELIVERIES.get(key) ?? "UNSPECIFIED";
}

function normalizeServerSendStatus(raw) {
  if (raw == null) return "unknown-durability";
  const key = typeof raw === "string" ? raw.trim().toUpperCase() : raw;
  return SERVER_SEND_STATUSES.get(key) ?? "unknown-durability";
}

function detectDeviceTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.length > 0 ? tz : undefined;
  } catch {
    return undefined;
  }
}

function resolveBackendCredentials(session, { appSessionOptions } = {}) {
  const state = reconnectStates.get(session);
  if (state?.override || hasGatewayOverrideEnv()) {
    return null;
  }
  const effectiveAppOptions = appSessionOptions ?? state?.appSessionOptions;
  const envToken = accessTokenFromEnv();
  if (envToken) {
    return { accessToken: envToken, appSessionOptions: effectiveAppOptions };
  }
  if (state?.accessToken) {
    return { accessToken: state.accessToken, teamId: state.teamId, appSessionOptions: effectiveAppOptions };
  }
  if (state?.accountKey || state?.fromApp || appSessionOptions !== undefined) {
    const loadOptions = {
      ...effectiveAppOptions,
      ...(state?.accountKey ? { expectedAccountKey: state.accountKey } : {}),
    };
    try {
      const creds = loadGrokBotAppCredentials(loadOptions);
      if (creds?.accessToken) {
        return { ...creds, appSessionOptions: effectiveAppOptions };
      }
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ACCOUNT_CHANGED") throw error;
      return null;
    }
  }
  return null;
}

function isServerBotBoxRejection(error) {
  return error instanceof GatewayError && error.status === 409 && error.reason === "server-bot-unsupported";
}

function isDefinitiveSendBoxRefusal(error) {
  return (
    isServerBotBoxRejection(error) ||
    (error instanceof GatewayError && error.status === 502 && error.reason === "sand-send-refused")
  );
}

function assertNoServerRefusal(body, method) {
  if (!body || typeof body !== "object" || !body.refusal || typeof body.refusal !== "object") return;
  const refusal = body.refusal;
  const failureCode = pick(refusal, "failureCode", "failure_code");
  const refusalMessage = pick(refusal, "message") || failureCode || "refused";
  const err = new GatewayError(
    `${method} refused: ${redactSecrets(String(refusalMessage).slice(0, 300))}`,
    {
      method,
      code: failureCode ? String(failureCode) : undefined,
      reason: "server-request-refused",
      hint: "The backend refused the request (not applied; inspect the refusal detail before retrying).",
    },
  );
  err.delivery = "rejected";
  throw err;
}

async function backendCall(credentials, method, payload = {}, { signal, timeZone, preserveDeadlineOnAbort = false } = {}) {
  assertGatewayActive(signal);
  const url = assertAllowedCredentialUrl(backendBase(), { kind: "backend" }) + "/aiserver.v1.GrokBotService/" + method;
  const options = {
    method: "POST",
    redirect: "error",
    signal: gatewayDeadline(preserveDeadlineOnAbort ? undefined : signal),
    headers: backendRpcHeaders(credentials.accessToken, {
      teamId: credentials.teamId,
      appSessionOptions: credentials.appSessionOptions,
      ...(timeZone !== undefined ? { timeZone } : {}),
      requestId: randomUUID(),
    }),
    body: JSON.stringify(payload),
  };
  assertGatewayActive(signal);
  let res, body;
  try {
    res = await fetch(url, options);
    body = await readJson(res);
  } catch (error) {
    if (!preserveDeadlineOnAbort) assertGatewayActive(signal);
    throw wrapFetchError(method, url, error);
  }
  if (!preserveDeadlineOnAbort) assertGatewayActive(signal);
  if (!res.ok) {
    const detail = body.message || body.error || body.raw || res.statusText;
    const classified = classifyHttpFailure(method, res.status, res.headers, detail);
    const suffix = classified.hint ? ` — ${classified.hint}` : "";
    throw new GatewayError(
      method + " failed: " + res.status + " " + redactSecrets(String(detail).slice(0, 300)) + suffix,
      { status: res.status, method, ...classified },
    );
  }
  return body;
}

async function getServerSendStatus(credentials, { agentId, messageId }, { signal } = {}) {
  const body = await backendCall(credentials, "GetGrokBotSendStatus", { agentId, messageId }, { signal });
  const echoEntryId = pick(body, "echoEntryId", "echo_entry_id");
  const rejectionCode = pick(body, "rejectionCode", "rejection_code");
  return {
    status: normalizeServerSendStatus(body.status),
    ...(echoEntryId ? { echoEntryId: String(echoEntryId) } : {}),
    ...(rejectionCode ? { rejectionCode: String(rejectionCode) } : {}),
  };
}

async function sendServerUserMessage(credentials, { agentId, prompt, clientNonce, replyToId }, { signal } = {}) {
  const payload = {
    agentId,
    messageId: clientNonce,
    text: prompt,
    sentAtMs: String(Date.now()),
    source: 1, // GrokBotClientSurface.DESKTOP
    initiator: 1, // GrokBotUserMessageInitiator.USER
    sendSource: 1, // GrokBotSendSource.CHAT
  };
  if (replyToId) payload.replyToId = replyToId;
  const body = await backendCall(credentials, "SendGrokBotUserMessage", payload, {
    signal,
    timeZone: detectDeviceTimeZone(),
    preserveDeadlineOnAbort: true,
  });
  const delivery = normalizeUserMessageDelivery(body.delivery);
  if (delivery === "REFUSED") {
    const refusal = body.refusal && typeof body.refusal === "object" ? body.refusal : {};
    const failureCode = pick(refusal, "failureCode", "failure_code");
    const refusalMessage = pick(refusal, "message") || failureCode || "refused";
    const err = new GatewayError(
      "SendGrokBotUserMessage refused: " + redactSecrets(String(refusalMessage).slice(0, 300)),
      {
        method: "SendGrokBotUserMessage",
        code: failureCode ? String(failureCode) : undefined,
        reason: "server-send-refused",
        hint: "The backend refused the message (not delivered; inspect the refusal detail before retrying).",
      },
    );
    err.delivery = "rejected";
    throw err;
  }
  const accepted = delivery === "ACCEPTED_BOX" || delivery === "ACCEPTED_TEMPORAL" || delivery === "DUPLICATE" || body.dispatched === true;
  const workflowId = pick(body, "workflowId", "workflow_id");
  const taskId = pick(body, "taskId", "task_id");
  return {
    ...(accepted ? { accepted: true } : {}),
    route: "server",
    delivery,
    ...(body.dispatched !== undefined ? { dispatched: Boolean(body.dispatched) } : {}),
    ...(body.mode !== undefined ? { mode: body.mode } : {}),
    ...(workflowId ? { workflowId: String(workflowId) } : {}),
    ...(taskId ? { taskId: String(taskId) } : {}),
  };
}

export async function sendPrompt(session, ref, prompt, extra = {}) {
  assertGatewayActive(extra.signal);
  const rec = await resolveRef(session, ref, { signal: extra.signal });
  const clientNonce = typeof extra.clientNonce === "string" && extra.clientNonce.trim()
    ? extra.clientNonce.trim()
    : randomUUID();
  const body = {
    agentId: rec.id,
    prompt,
    clientNonce,
  };
  if (extra.replyToId) body.replyToId = extra.replyToId;
  let data;
  let usedServerRoute = false;
  let serverCredentials = null;
  const sendViaServer = async (creds) => {
    usedServerRoute = true;
    serverCredentials = creds;
    return sendServerUserMessage(
      creds,
      { agentId: rec.id, prompt, clientNonce: body.clientNonce, replyToId: extra.replyToId },
      { signal: extra.signal },
    );
  };
  try {
    if (rec.harness === "temporal") {
      const creds = resolveBackendCredentials(session, { appSessionOptions: extra.appSessionOptions });
      if (creds) {
        data = await sendViaServer(creds);
      } else {
        data = await gatewayCall(session, "sendPrompt", body, { signal: extra.signal });
      }
    } else {
      try {
        data = await gatewayCall(session, "sendPrompt", body, { signal: extra.signal });
      } catch (boxErr) {
        // HTTP 409 server-bot-unsupported and HTTP 502 sand-send-refused are definitive
        // box-side rejections (message was not delivered). Route to backend
        // SendGrokBotUserMessage with the same clientNonce when active Grok Bot account
        // credentials or CURSOR_ACCESS_TOKEN are available.
        if (isDefinitiveSendBoxRefusal(boxErr)) {
          const creds = resolveBackendCredentials(session, { appSessionOptions: extra.appSessionOptions });
          if (creds) {
            data = await sendViaServer(creds);
          } else {
            throw boxErr;
          }
        } else {
          throw boxErr;
        }
      }
    }
  } catch (err) {
    // Delivery states: the server answered no (rejected) vs the request may have landed (unknown).
    // Never retry an unknown delivery blindly; read the thread first.
    const delivery = err?.delivery ?? (err instanceof GatewayError && err.status != null && err.status < 500 ? "rejected" : "unknown");
    let verification;
    if (delivery === "unknown" && extra.verify === true) {
      verification = await verifySendDelivery(session, rec.id, body.clientNonce, {
        signal: extra.signal,
        delaysMs: extra.verifyDelaysMs,
        serverCredentials: usedServerRoute ? serverCredentials : null,
      });
      if (verification.status === "delivered") {
        return {
          target: rec,
          result: usedServerRoute ? { route: "server" } : {},
          delivery: "accepted",
          clientNonce: body.clientNonce,
          messageId: verification.messageId,
          verification: { ...verification, recoveredFromError: true },
        };
      }
      if (verification.status === "rejected") {
        throw serverStatusRejectedError(verification, rec, body.clientNonce);
      }
    }
    const error = delivery === "unknown" && err instanceof Error && !/delivery unknown/.test(err.message)
      ? Object.assign(new Error(err.message, { cause: err }), err, { name: err.name })
      : err;
    if (error && error.delivery == null) error.delivery = delivery;
    if (error && error.targetId == null) error.targetId = rec.id;
    if (error && error.clientNonce == null) error.clientNonce = body.clientNonce;
    if (error && verification !== undefined) error.verification = verification;
    if (error !== err) error.message += " (delivery unknown; check the thread before resending)";
    throw error;
  }
  let messageId = data && typeof data === "object" && typeof data.messageId === "string" ? data.messageId : null;
  let verification;
  // Current Grok Bot gateways answer `{ accepted: true }` without a messageId. A bare flag is not a
  // receipt, so look for our clientNonce in the transcript tail (and for server-routed sends,
  // GetGrokBotSendStatus) and use that confirmed entry id instead.
  if (!messageId && ((data && typeof data === "object" && data.accepted === true) || extra.verify === true)) {
    verification = await verifySendDelivery(session, rec.id, body.clientNonce, {
      signal: extra.signal,
      delaysMs: extra.verifyDelaysMs,
      serverCredentials: usedServerRoute ? serverCredentials : null,
    });
    if (verification.status === "delivered") {
      messageId = verification.messageId;
    } else if (verification.status === "rejected") {
      throw serverStatusRejectedError(verification, rec, body.clientNonce);
    }
  }
  // Only a confirmed receipt counts as accepted; anything else is unknown, never a silent accept.
  // ponytail: full send/execution correlation envelope stays in #37.
  return {
    target: rec,
    result: data && typeof data === "object" ? data : {},
    delivery: messageId ? "accepted" : "unknown",
    clientNonce: body.clientNonce,
    ...(messageId ? { messageId } : {}),
    ...(verification !== undefined ? { verification } : {}),
  };
}

const DEFAULT_VERIFY_DELAYS_MS = [150, 350];
const DEFAULT_SERVER_VERIFY_DELAYS_MS = [150, 350, 700];

function serverStatusRejectedError(verification, rec, clientNonce) {
  const detail = verification.rejectionCode ? `: ${verification.rejectionCode}` : "";
  const err = new GatewayError(
    `SendGrokBotUserMessage rejected${detail}`,
    {
      method: "GetGrokBotSendStatus",
      code: verification.rejectionCode,
      reason: "server-send-rejected",
      hint: "The backend reported the message as rejected (not delivered; inspect the rejection code before retrying).",
    },
  );
  err.delivery = "rejected";
  err.targetId = rec.id;
  err.clientNonce = clientNonce;
  err.verification = verification;
  return err;
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function entryMatchesNonce(entry, clientNonce) {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.id !== "string" || !entry.id) return false;
  if (entry.id === clientNonce) return true;
  if (entry.clientNonce === clientNonce) return true;
  if (entry.metadata && typeof entry.metadata === "object" && entry.metadata.clientNonce === clientNonce) {
    return true;
  }
  return false;
}

// Read-only bounded polling of GetGrokBotSendStatus for server-routed (temporal) sends.
// Handles ACCEPTED, REJECTED, bounded PENDING retries, and NOT_FOUND / unavailable fallback.
async function verifySendInServerStatus(serverCredentials, agentId, clientNonce, { signal, delaysMs = DEFAULT_SERVER_VERIFY_DELAYS_MS } = {}) {
  const schedule = [0, ...(Array.isArray(delaysMs) ? delaysMs : [])];
  let attempts = 0;
  let lastStatus = null;
  for (const delay of schedule) {
    if (signal?.aborted) {
      return { outcome: "aborted", attempts };
    }
    if (delay > 0) {
      await sleepWithSignal(delay, signal);
      if (signal?.aborted) {
        return { outcome: "aborted", attempts };
      }
    }
    attempts += 1;
    try {
      const statusResult = await getServerSendStatus(serverCredentials, { agentId, messageId: clientNonce }, { signal });
      lastStatus = statusResult.status;
      if (statusResult.status === "accepted") {
        return {
          outcome: "delivered",
          verification: {
            status: "delivered",
            checked: true,
            method: "sendStatus",
            messageId: statusResult.echoEntryId || clientNonce,
            attempts,
          },
        };
      }
      if (statusResult.status === "rejected") {
        return {
          outcome: "rejected",
          verification: {
            status: "rejected",
            checked: true,
            method: "sendStatus",
            attempts,
            reason: "server-rejected",
            ...(statusResult.rejectionCode ? { rejectionCode: statusResult.rejectionCode } : {}),
          },
        };
      }
      if (statusResult.status === "pending") {
        continue;
      }
      // "not-found" or "unknown-durability" -> fall back to transcript tail check.
      return { outcome: "fallback", attempts, lastStatus: statusResult.status };
    } catch {
      if (signal?.aborted) {
        return { outcome: "aborted", attempts };
      }
      // Best-effort read-only check; fall back to transcript tail when unavailable.
      return { outcome: "fallback", attempts, lastStatus: "error" };
    }
  }
  if (lastStatus === "pending") {
    return {
      outcome: "pending-exhausted",
      verification: {
        status: "unknown",
        checked: true,
        method: "sendStatus",
        attempts,
        reason: "server-pending",
      },
    };
  }
  return { outcome: "fallback", attempts, lastStatus };
}

async function verifySendDelivery(session, agentId, clientNonce, { signal, delaysMs, serverCredentials = null } = {}) {
  let priorAttempts = 0;
  if (serverCredentials && !signal?.aborted) {
    const serverCheck = await verifySendInServerStatus(serverCredentials, agentId, clientNonce, {
      signal,
      delaysMs: delaysMs !== undefined ? delaysMs : DEFAULT_SERVER_VERIFY_DELAYS_MS,
    });
    if (
      serverCheck.outcome === "delivered" ||
      serverCheck.outcome === "rejected" ||
      serverCheck.outcome === "pending-exhausted"
    ) {
      return serverCheck.verification;
    }
    if (serverCheck.outcome === "aborted") {
      return {
        status: "unknown",
        checked: true,
        method: "sendStatus",
        attempts: serverCheck.attempts,
        reason: "aborted",
      };
    }
    priorAttempts = serverCheck.attempts;
  }
  const transcriptCheck = await verifySendInTranscript(session, agentId, clientNonce, {
    signal,
    delaysMs: delaysMs !== undefined ? delaysMs : DEFAULT_VERIFY_DELAYS_MS,
  });
  return priorAttempts > 0
    ? { ...transcriptCheck, attempts: priorAttempts + transcriptCheck.attempts }
    : transcriptCheck;
}

// Best effort: polls getAgentTranscriptTail with bounded delays looking for our clientNonce.
// Any failure leaves the send `unknown` rather than throwing after the prompt left, and NEVER resends.
async function verifySendInTranscript(session, agentId, clientNonce, { signal, delaysMs = DEFAULT_VERIFY_DELAYS_MS } = {}) {
  const schedule = [0, ...(Array.isArray(delaysMs) ? delaysMs : [])];
  let attempts = 0;
  let readFailed = false;
  for (let i = 0; i < schedule.length; i += 1) {
    const delay = schedule[i];
    if (signal?.aborted) break;
    if (delay > 0) {
      await sleepWithSignal(delay, signal);
      if (signal?.aborted) break;
    }
    attempts += 1;
    const limit = i === schedule.length - 1 && schedule.length > 1 ? 100 : 50;
    try {
      const data = await gatewayCall(session, "getAgentTranscriptTail", { id: agentId, limit }, { signal });
      const entries = data && Array.isArray(data.entries) ? data.entries : [];
      const hit = entries.find((e) => entryMatchesNonce(e, clientNonce));
      if (hit) {
        return { status: "delivered", checked: true, method: "clientNonce", messageId: hit.id, attempts };
      }
      readFailed = false;
    } catch (error) {
      readFailed = true;
      if (signal?.aborted || (error instanceof GatewayError && error.status != null && error.status >= 400 && error.status < 500)) {
        break;
      }
    }
  }
  return {
    status: "unknown",
    checked: true,
    attempts,
    reason: signal?.aborted ? "aborted" : readFailed ? "transcript-read-failed" : "nonce-not-found",
  };
}

function parseOptionalNonNegativeInt(value, label) {
  if (value === undefined || value === null) return undefined;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new GatewayError(`${label} must be a non-negative integer.`);
  }
  return num;
}

function parseOptionalTimestampMs(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) throw new GatewayError(`${label} must be a valid timestamp.`);
    return Math.trunc(value);
  }
  const str = String(value).trim();
  if (!str) return undefined;
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (!Number.isSafeInteger(num) || num < 0) throw new GatewayError(`${label} must be a valid timestamp.`);
    return num;
  }
  const parsed = Date.parse(str);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new GatewayError(`Invalid ${label} timestamp "${value}". Use ISO-8601 or epoch milliseconds.`);
  }
  return parsed;
}

async function fetchTranscriptPageById(session, agentId, limit, { beforeSeq, sinceMs, untilMs, signal } = {}) {
  const bounded = Math.min(Math.max(Math.trunc(limit) || 40, 1), 200);
  const seq = parseOptionalNonNegativeInt(beforeSeq, "beforeSeq");
  const since = parseOptionalTimestampMs(sinceMs, "since");
  const until = parseOptionalTimestampMs(untilMs, "until");
  if (since !== undefined && until !== undefined && since > until) {
    throw new GatewayError("since must be earlier than or equal to until.");
  }
  if (since !== undefined || until !== undefined) {
    // Desktop 1.11.1 rEn: getAgentTranscriptPage requires untilMs (rpcNumber).
    const body = {
      id: agentId,
      limit: bounded,
      ...(seq !== undefined ? { beforeSeq: seq } : {}),
      ...(since !== undefined ? { sinceMs: since } : {}),
      untilMs: until !== undefined ? until : Date.now(),
    };
    return gatewayCall(session, "getAgentTranscriptPage", body, { signal });
  }
  const body = {
    id: agentId,
    limit: bounded,
    ...(seq !== undefined ? { beforeSeq: seq } : {}),
  };
  return gatewayCall(session, "getAgentTranscriptTail", body, { signal });
}

export async function getTranscriptTail(session, ref, limit = 40, options = {}) {
  const rec = await resolveRef(session, ref, { signal: options?.signal });
  const data = await fetchTranscriptPageById(session, rec.id, limit, options);
  return { target: rec, transcript: data };
}

export async function exportTranscript(session, ref, options = {}) {
  const {
    beforeSeq,
    sinceMs,
    untilMs,
    limit = 500,
    maxPages = 25,
    pageSize = 200,
    signal,
  } = options;
  const maxEntries = Math.min(Math.max(Math.trunc(Number(limit) || 500), 1), 5000);
  const boundedPages = Math.min(Math.max(Math.trunc(Number(maxPages) || 25), 1), 100);
  const boundedPageSize = Math.min(Math.max(Math.trunc(Number(pageSize) || 200), 1), 200);

  const target = await resolveRef(session, ref, { signal });
  let cursor = parseOptionalNonNegativeInt(beforeSeq, "beforeSeq");
  const seenIds = new Set();
  const collected = [];
  let pages = 0;
  let truncated = false;
  let nextBeforeSeq;

  for (let pageIndex = 0; pageIndex < boundedPages; pageIndex += 1) {
    assertGatewayActive(signal);
    const remaining = maxEntries - collected.length;
    if (remaining <= 0) {
      truncated = nextBeforeSeq !== undefined;
      break;
    }
    const reqLimit = Math.min(boundedPageSize, remaining);
    const data = await fetchTranscriptPageById(session, target.id, reqLimit, {
      beforeSeq: cursor,
      sinceMs,
      untilMs,
      signal,
    });
    pages += 1;
    const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
    const deduped = [];
    for (const entry of rawEntries) {
      const id = sourceEntryId(entry);
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      deduped.push(entry);
    }
    if (deduped.length > 0) {
      collected.unshift(...deduped);
    }
    const rawNext = data?.nextBeforeSeq;
    const candidateNext =
      typeof rawNext === "number" && Number.isInteger(rawNext) && rawNext > 0
        ? rawNext
        : undefined;
    if (candidateNext === undefined || (cursor !== undefined && candidateNext >= cursor)) {
      nextBeforeSeq = undefined;
      break;
    }
    nextBeforeSeq = candidateNext;
    cursor = candidateNext;
    if (collected.length >= maxEntries || pageIndex === boundedPages - 1) {
      truncated = true;
      break;
    }
  }

  const finalEntries = collected.length > maxEntries ? collected.slice(-maxEntries) : collected;
  return {
    target,
    entries: finalEntries,
    pages,
    truncated,
    ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
  };
}

function normalizeServerSearchMatch(raw) {
  if (!raw || typeof raw !== "object") return null;
  const agentId = pick(raw, "agentId", "agent_id") || "";
  const entryId = pick(raw, "entryId", "entry_id", "id") || "";
  if (!entryId) return null;
  const seqRaw = pick(raw, "seq");
  const seq = seqRaw !== undefined && Number.isFinite(Number(seqRaw)) ? Number(seqRaw) : undefined;
  const tsRaw = pick(raw, "timestampMs", "timestamp_ms");
  const timestampMs = tsRaw !== undefined && Number.isFinite(Number(tsRaw)) ? Number(tsRaw) : undefined;
  const role = raw.role === "user" ? "user" : typeof raw.role === "string" && raw.role ? raw.role : "assistant";
  const snippet = typeof raw.snippet === "string"
    ? raw.snippet
    : typeof raw.text === "string"
      ? raw.text
      : typeof raw.preview === "string"
        ? raw.preview
        : "";
  return {
    ...(agentId ? { agentId: String(agentId) } : {}),
    entryId: String(entryId),
    ...(seq !== undefined ? { seq } : {}),
    role,
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    snippet,
  };
}

function normalizeBoxSearchMatch(raw, fallbackAgentId) {
  if (!raw || typeof raw !== "object") return null;
  const entryId = pick(raw, "entryId", "entry_id", "id") || "";
  if (!entryId) return null;
  const agentId = pick(raw, "agentId", "agent_id") || fallbackAgentId || "";
  const seqRaw = pick(raw, "seq");
  const seq = seqRaw !== undefined && Number.isFinite(Number(seqRaw)) ? Number(seqRaw) : undefined;
  const tsRaw = pick(raw, "timestampMs", "timestamp_ms");
  const timestampMs = tsRaw !== undefined && Number.isFinite(Number(tsRaw)) ? Number(tsRaw) : undefined;
  const role = typeof raw.role === "string" && raw.role ? raw.role : typeof raw.kind === "string" && raw.kind ? raw.kind : "message";
  const snippet =
    typeof raw.snippet === "string"
      ? raw.snippet
      : typeof raw.text === "string"
        ? raw.text
        : typeof raw.content === "string"
          ? raw.content
          : raw.message && typeof raw.message === "object" && typeof raw.message.content === "string"
            ? raw.message.content
            : typeof raw.preview === "string"
              ? raw.preview
              : "";
  return {
    ...(agentId ? { agentId: String(agentId) } : {}),
    entryId: String(entryId),
    ...(seq !== undefined ? { seq } : {}),
    role,
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    snippet,
  };
}

export async function searchTranscripts(session, query, options = {}) {
  const q = String(query ?? "").trim();
  if (!q) throw new GatewayError("Search query cannot be empty.");
  const boundedLimit = Math.min(Math.max(Math.trunc(Number(options.limit) || 20), 1), 200);
  const seq = parseOptionalNonNegativeInt(options.beforeSeq, "beforeSeq");
  const continuation = typeof options.continuation === "string" && options.continuation.trim()
    ? options.continuation.trim()
    : undefined;
  const { signal, appSessionOptions } = options;
  assertGatewayActive(signal);

  const searchViaServer = async (creds, agentId) => {
    // Desktop 1.11.1 SearchGrokBotTranscriptsRequest: target 1 = MESSAGES
    const payload = {
      target: 1,
      query: q,
      limit: boundedLimit,
      ...(agentId ? { agentId } : {}),
      ...(seq !== undefined ? { beforeSeq: seq } : {}),
      ...(continuation ? { continuation } : {}),
    };
    const data = await backendCall(creds, "SearchGrokBotTranscripts", payload, { signal });
    const rawMatches = Array.isArray(data?.messageMatches)
      ? data.messageMatches
      : Array.isArray(data?.message_matches)
        ? data.message_matches
        : [];
    const matches = rawMatches.map(normalizeServerSearchMatch).filter(Boolean);
    const nextCont = pick(data, "continuation");
    const complete = Boolean(data?.complete);
    const coverage = nextCont ? "resumable" : complete ? "complete" : "recent";
    return {
      route: "server",
      query: q,
      matches,
      coverage,
      complete,
      ...(nextCont ? { continuation: String(nextCont) } : {}),
    };
  };

  const creds = resolveBackendCredentials(session, { appSessionOptions });

  if (options.target === undefined || options.target === null || String(options.target).trim() === "") {
    if (!creds) {
      throw new GatewayError(
        "Global cloud search requires active Grok Bot account credentials or CURSOR_ACCESS_TOKEN (or pass a target bot/group to search via the box gateway).",
        {
          method: "SearchGrokBotTranscripts",
          reason: "auth-failed",
          hint: "Sign in to Grok Bot desktop, set CURSOR_ACCESS_TOKEN, or pass a <target> bot/group name.",
        },
      );
    }
    return searchViaServer(creds, undefined);
  }

  const target = await resolveRef(session, options.target, { signal, appSessionOptions, fallbackToBackend: true });
  if ((target.harness === "temporal" || continuation !== undefined) && creds) {
    const out = await searchViaServer(creds, target.id);
    return { ...out, target };
  }

  try {
    const data = await gatewayCall(
      session,
      "searchConversation",
      {
        agentId: target.id,
        query: q,
        ...(seq !== undefined ? { beforeSeq: seq } : {}),
        limit: boundedLimit,
      },
      { signal },
    );
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data?.matches)
        ? data.matches
        : Array.isArray(data?.entries)
          ? data.entries
          : Array.isArray(data?.results)
            ? data.results
            : [];
    const matches = rawList.map((m) => normalizeBoxSearchMatch(m, target.id)).filter(Boolean);
    const nextBeforeSeq =
      typeof data?.nextBeforeSeq === "number" && Number.isInteger(data.nextBeforeSeq) && data.nextBeforeSeq > 0
        ? data.nextBeforeSeq
        : undefined;
    return {
      route: "box",
      target,
      query: q,
      matches,
      coverage: nextBeforeSeq !== undefined ? "resumable" : "complete",
      complete: nextBeforeSeq === undefined,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
    };
  } catch (boxErr) {
    if (
      creds &&
      boxErr instanceof GatewayError &&
      (isServerBotBoxRejection(boxErr) || BACKEND_FALLBACK_REASONS.has(boxErr.reason))
    ) {
      const out = await searchViaServer(creds, target.id);
      return { ...out, target };
    }
    throw boxErr;
  }
}

export async function getThread(session, ref, rootId, options = {}) {
  const rec = await resolveRef(session, ref, { signal: options?.signal });
  const data = await gatewayCall(session, "getAgentThread", { id: rec.id, rootId }, { signal: options?.signal });
  return { target: rec, thread: data };
}

const WAIT_DEFAULT_TIMEOUT_MS = 60_000;
const WAIT_MAX_TIMEOUT_MS = 600_000;
const WAIT_DEFAULT_INTERVAL_MS = 1_500;
const WAIT_MIN_INTERVAL_MS = 50;
const WAIT_MAX_INTERVAL_MS = 30_000;

function lastEntryId(entries, fallback = "") {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const id = sourceEntryId(entries[i]);
    if (id) return id;
  }
  return fallback;
}

export function isBotReplyEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.role === "user" || entry.kind === "user-message") return false;
  if (grokApproval(entry)) return false;
  if (entry.kind === "send-message") {
    const type = entry.message && typeof entry.message === "object" ? entry.message.type : undefined;
    if (type === "auto-review-approval" || type === "local-tool-permission") return false;
    return true;
  }
  if (entry.role === "assistant" || entry.role === "bot" || entry.role === "agent") return true;
  if (entry.kind === "assistant-message") return true;
  return false;
}

/**
 * Strictly read-only bounded polling wait for a bot reply in a Grok Bot thread.
 * Resolves the target once, then polls `getAgentTranscriptTail` until a new bot reply
 * (or pending approval card) appears, or `timeoutMs` / `signal` expires.
 */
export async function waitForReply(session, ref, options = {}) {
  const {
    after,
    clientNonce,
    timeoutMs = WAIT_DEFAULT_TIMEOUT_MS,
    intervalMs = WAIT_DEFAULT_INTERVAL_MS,
    limit = 40,
    signal,
  } = options;
  if (after !== undefined && clientNonce !== undefined) {
    throw new GatewayError("Specify either after or clientNonce, not both.");
  }
  const boundedTimeoutMs = Math.min(Math.max(Math.trunc(Number(timeoutMs) || WAIT_DEFAULT_TIMEOUT_MS), 1), WAIT_MAX_TIMEOUT_MS);
  const boundedIntervalMs = Math.min(Math.max(Math.trunc(Number(intervalMs) || WAIT_DEFAULT_INTERVAL_MS), WAIT_MIN_INTERVAL_MS), WAIT_MAX_INTERVAL_MS);
  const boundedLimit = Math.min(Math.max(Math.trunc(Number(limit) || 40), 1), 200);

  assertGatewayActive(signal);
  const target = await resolveRef(session, ref, { signal });
  const startedAt = Date.now();
  const deadline = startedAt + boundedTimeoutMs;
  let polls = 0;
  let lastCursor = typeof after === "string" ? after : "";
  let baselineCaptured = after !== undefined || clientNonce !== undefined;
  let baselineCursor = typeof after === "string" ? after : "";
  let lastError;

  for (;;) {
    if (signal?.aborted) {
      return { status: "aborted", target, cursor: lastCursor, polls, elapsedMs: Date.now() - startedAt };
    }
    polls += 1;
    try {
      const data = await gatewayCall(session, "getAgentTranscriptTail", { id: target.id, limit: boundedLimit }, { signal });
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      lastCursor = lastEntryId(entries, lastCursor);
      lastError = undefined;

      let incoming = [];
      let nonceRequestId;
      if (after !== undefined) {
        const idx = entries.findIndex((entry) => sourceEntryId(entry) === after);
        if (idx === -1) {
          return { status: "gap-reset", target, cursor: lastCursor, polls, elapsedMs: Date.now() - startedAt };
        }
        incoming = entries.slice(idx + 1);
      } else if (clientNonce !== undefined) {
        const idx = entries.findIndex((entry) => entryMatchesNonce(entry, clientNonce));
        if (idx !== -1) {
          const anchor = entries[idx];
          if (typeof anchor?.requestId === "string" && anchor.requestId) {
            nonceRequestId = anchor.requestId;
          }
          incoming = entries.slice(idx + 1);
        }
      } else if (!baselineCaptured) {
        baselineCursor = lastEntryId(entries, "");
        baselineCaptured = true;
      } else if (baselineCursor === "") {
        incoming = entries;
      } else {
        const idx = entries.findIndex((entry) => sourceEntryId(entry) === baselineCursor);
        if (idx === -1) {
          return { status: "gap-reset", target, cursor: lastCursor, polls, elapsedMs: Date.now() - startedAt };
        }
        incoming = entries.slice(idx + 1);
      }

      if (incoming.length > 0) {
        let replies = incoming.filter(isBotReplyEntry);
        if (nonceRequestId && replies.some((entry) => entry.requestId === nonceRequestId)) {
          replies = replies.filter((entry) => entry.requestId === nonceRequestId);
        }
        if (replies.length > 0) {
          return {
            status: "replied",
            target,
            cursor: lastCursor,
            polls,
            elapsedMs: Date.now() - startedAt,
            reply: replies[replies.length - 1],
            entries: replies,
          };
        }
        const approvals = incoming.map(grokApproval).filter(Boolean);
        if (approvals.length > 0) {
          return {
            status: "needs-approval",
            target,
            cursor: lastCursor,
            polls,
            elapsedMs: Date.now() - startedAt,
            approval: approvals[0],
          };
        }
      }
    } catch (error) {
      if (signal?.aborted) {
        return { status: "aborted", target, cursor: lastCursor, polls, elapsedMs: Date.now() - startedAt };
      }
      if (
        error instanceof GatewayError &&
        error.status != null &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429
      ) {
        throw error;
      }
      lastError = redactSecrets(error instanceof Error ? error.message : String(error));
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        status: "timeout",
        target,
        cursor: lastCursor,
        polls,
        elapsedMs: Date.now() - startedAt,
        ...(lastError ? { lastError } : {}),
      };
    }
    await sleepWithSignal(Math.min(boundedIntervalMs, remaining), signal);
  }
}

async function readGrokApprovals(session, ref, options = {}) {
  const { target, transcript } = await getTranscriptTail(session, ref, 200, options);
  if (!Array.isArray(transcript?.entries) || transcript.entries.length > 200) throw new GatewayError("Invalid approval transcript coverage");
  return {
    record: target,
    target: { id: target.id, name: target.name },
    approvals: transcript.entries.map(grokApproval).filter(Boolean),
    coverage: "Latest 200 transcript entries only; older requests require the owning Grok UI.",
  };
}

export async function listGrokApprovals(session, ref, options = {}) {
  const { target, approvals, coverage } = await readGrokApprovals(session, ref, options);
  return { target, approvals, coverage };
}

export async function respondGrokApproval(session, ref, input, extra = {}) {
  const { entryId, requestId, decision } = grokApprovalResponseSchema.parse({ ...input, target: ref });
  const { record, target, approvals } = await readGrokApprovals(session, ref, { signal: extra.signal });
  const matches = approvals.filter(card => card.entryId === entryId && card.requestId === requestId);
  if (matches.length !== 1) throw new GatewayError("Stale, foreign or unsupported Grok approval; refresh pending requests or use the owning Grok UI");
  const approval = matches[0];
  if (decision === "accept" && approval.truncated) throw new GatewayError("Approval details are truncated; acceptance requires the owning Grok UI");
  const local = approval.type === "local-tool-permission";

  const resolveViaServer = async (creds) => {
    if (local) {
      // GrokBotLocalToolPermissionCardResolution: 1 = ALLOW_ONCE, 2 = DENY
      const body = await backendCall(creds, "ResolveGrokBotLocalToolPermission", {
        agentId: target.id,
        entryId,
        requestId,
        resolution: decision === "accept" ? 1 : 2,
      }, { signal: extra.signal });
      assertNoServerRefusal(body, "ResolveGrokBotLocalToolPermission");
    } else {
      // GrokBotAutoReviewApprovalResolution: 1 = APPROVED, 2 = DENIED; approvalPlatform = "desktop"
      await backendCall(creds, "ResolveGrokBotAutoReviewApproval", {
        agentId: target.id,
        requestId,
        resolution: decision === "accept" ? 1 : 2,
        approvalPlatform: "desktop",
      }, { signal: extra.signal });
    }
  };

  let usedServerRoute = false;
  const creds = resolveBackendCredentials(session, { appSessionOptions: extra.appSessionOptions });
  if (record.harness === "temporal" && creds) {
    await resolveViaServer(creds);
    usedServerRoute = true;
  } else {
    try {
      await gatewayCall(session, local ? "resolveLocalToolPermission" : "resolveAutoReviewApproval", {
        agentId: target.id, entryId, requestId,
        resolution: local ? (decision === "accept" ? "allow-once" : "deny") : (decision === "accept" ? "approved" : "denied"),
      }, { signal: extra.signal });
    } catch (boxErr) {
      if (isServerBotBoxRejection(boxErr) && creds) {
        await resolveViaServer(creds);
        usedServerRoute = true;
      } else {
        throw boxErr;
      }
    }
  }
  return { target, entryId, requestId, decision, delivery: "accepted", ...(usedServerRoute ? { route: "server" } : {}) };
}

async function runSessionControl(session, ref, { boxMethod, serverMethod, buildServerPayload, sessionId, signal, appSessionOptions }) {
  assertGatewayActive(signal);
  const rec = await resolveRef(session, ref, { signal, appSessionOptions, fallbackToBackend: true });
  const normalizedSessionId = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : undefined;
  const boxPayload = { id: rec.id, ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}) };
  const serverPayload = buildServerPayload(rec.id, normalizedSessionId);
  const creds = resolveBackendCredentials(session, { appSessionOptions });

  let route = "box";
  let data;
  if (rec.harness === "temporal" && creds) {
    route = "server";
    data = await backendCall(creds, serverMethod, serverPayload, { signal });
  } else {
    try {
      data = await gatewayCall(session, boxMethod, boxPayload, { signal });
    } catch (boxErr) {
      if (isServerBotBoxRejection(boxErr) && creds) {
        route = "server";
        data = await backendCall(creds, serverMethod, serverPayload, { signal });
      } else {
        throw boxErr;
      }
    }
  }
  return { target: rec, route, data: data && typeof data === "object" ? data : {}, ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}) };
}

export async function interruptAgentRun(session, ref, options = {}) {
  const out = await runSessionControl(session, ref, {
    boxMethod: "interruptAgentRun",
    serverMethod: "InterruptGrokBotAgentRun",
    buildServerPayload: (agentId, sessionId) => ({
      agentId,
      reason: "user_interrupt",
      ...(sessionId ? { sessionId } : {}),
    }),
    ...options,
  });
  return {
    target: out.target,
    route: out.route,
    hadActiveRun: Boolean(out.data.hadActiveRun ?? out.data.had_active_run ?? false),
    ...(out.sessionId ? { sessionId: out.sessionId } : {}),
  };
}

export async function startFreshConversation(session, ref, options = {}) {
  const out = await runSessionControl(session, ref, {
    boxMethod: "startFreshConversation",
    serverMethod: "StartFreshGrokBotConversation",
    buildServerPayload: (agentId, sessionId) => ({
      agentId,
      ...(sessionId ? { sessionId } : {}),
    }),
    ...options,
  });
  return {
    target: out.target,
    route: out.route,
    ok: true,
    ...(out.sessionId ? { sessionId: out.sessionId } : {}),
  };
}

export async function rollBackConversation(session, ref, options = {}) {
  const out = await runSessionControl(session, ref, {
    boxMethod: "rollBackConversation",
    serverMethod: "RollBackGrokBotConversation",
    buildServerPayload: (agentId, sessionId) => ({
      agentId,
      ...(sessionId ? { sessionId } : {}),
    }),
    ...options,
  });
  return {
    target: out.target,
    route: out.route,
    ok: true,
    ...(out.sessionId ? { sessionId: out.sessionId } : {}),
  };
}

const PROBE_TIMEOUT_MS = 10_000;

function probeDeadline(signal, timeoutMs = PROBE_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Strictly read-only live gateway health and roster probe (never sends messages).
export async function probeGateway({ signal, appSessionOptions, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const connectStart = Date.now();
  let session;
  try {
    session = await connectGateway({ signal, appSessionOptions });
  } catch (error) {
    return {
      ok: false,
      connected: false,
      connectMs: Date.now() - connectStart,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
      ...(error && typeof error === "object" && typeof error.code === "string" ? { code: error.code } : {}),
      ...(error && typeof error === "object" && typeof error.reason === "string" ? { reason: error.reason } : {}),
      ...(error && typeof error === "object" && typeof error.status === "number" ? { status: error.status } : {}),
      ...(error && typeof error === "object" && typeof error.hint === "string" ? { hint: error.hint } : {}),
      ...(error && typeof error === "object" && typeof error.causeSummary === "string" ? { causeSummary: error.causeSummary } : {}),
    };
  }
  const connectMs = Date.now() - connectStart;

  const healthStart = Date.now();
  let health;
  let healthUrl = `${String(session.gatewayUrl || "").replace(/\/$/, "")}/health`;
  try {
    const base = assertAllowedCredentialUrl(session.gatewayUrl, { kind: "gateway" });
    healthUrl = `${base}/health`;
    const headers = { ...requestHeaders(session) };
    delete headers["content-type"];
    const res = await fetch(healthUrl, {
      method: "GET",
      redirect: "error",
      signal: probeDeadline(signal, timeoutMs),
      headers,
    });
    const text = await readTextCapped(res, 65536).catch(() => "");
    const latencyMs = Date.now() - healthStart;
    if (res.ok) {
      health = { ok: true, status: res.status, latencyMs };
    } else {
      const classified = classifyHttpFailure("health", res.status, res.headers, text);
      health = {
        ok: false,
        status: res.status,
        latencyMs,
        ...(classified.reason ? { reason: classified.reason } : {}),
        ...(classified.hint ? { hint: classified.hint } : {}),
      };
    }
  } catch (error) {
    const wrapped = wrapFetchError("health", healthUrl, error);
    health = {
      ok: false,
      latencyMs: Date.now() - healthStart,
      error: redactSecrets(wrapped instanceof Error ? wrapped.message : String(wrapped)),
      ...(wrapped && typeof wrapped === "object" && typeof wrapped.code === "string" ? { code: wrapped.code } : {}),
      ...(wrapped && typeof wrapped === "object" && typeof wrapped.reason === "string" ? { reason: wrapped.reason } : {}),
      ...(wrapped && typeof wrapped === "object" && typeof wrapped.hint === "string" ? { hint: wrapped.hint } : {}),
      ...(wrapped && typeof wrapped === "object" && typeof wrapped.causeSummary === "string" ? { causeSummary: wrapped.causeSummary } : {}),
    };
  }

  const listStart = Date.now();
  let listResult;
  try {
    const agents = await listAgents(session, { signal: probeDeadline(signal, timeoutMs) });
    const latencyMs = Date.now() - listStart;
    const bots = agents.filter((a) => !a.isGroup);
    const groups = agents.filter((a) => a.isGroup);
    const harnesses = {};
    for (const bot of bots) {
      const key = bot.harness || "unknown";
      harnesses[key] = (harnesses[key] || 0) + 1;
    }
    listResult = {
      ok: true,
      latencyMs,
      total: agents.length,
      bots: bots.length,
      groups: groups.length,
      harnesses,
    };
  } catch (error) {
    listResult = {
      ok: false,
      latencyMs: Date.now() - listStart,
      error: redactSecrets(error instanceof Error ? error.message : String(error)),
      ...(error && typeof error === "object" && typeof error.code === "string" ? { code: error.code } : {}),
      ...(error && typeof error === "object" && typeof error.reason === "string" ? { reason: error.reason } : {}),
      ...(error && typeof error === "object" && typeof error.status === "number" ? { status: error.status } : {}),
      ...(error && typeof error === "object" && typeof error.hint === "string" ? { hint: error.hint } : {}),
      ...(error && typeof error === "object" && typeof error.causeSummary === "string" ? { causeSummary: error.causeSummary } : {}),
    };
  }

  return {
    ok: Boolean(listResult.ok),
    connected: true,
    connectMs,
    health,
    listAgents: listResult,
  };
}
