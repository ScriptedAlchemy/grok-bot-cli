import { randomUUID } from "node:crypto";
import { ensureSandboxHeaders, headersFromEnsureSandbox, headersFromEnv, mergeGatewayHeaders, normalizeHeaderMap, requestHeaders } from "./headers.js";
import { grokBotActiveAccountKey, hasGrokBotAppCredentials, hasGrokBotGatewaySession, loadGrokBotAppCredentials, loadGrokBotGatewaySession } from "./app-session.js";
import { AVATAR_COLORS, AVATAR_SHAPES, MAX_GROUP_MEMBERS } from "./store.js";
import { assertAllowedCredentialUrl, redactSecrets } from "./url-policy.js";
import { grokApproval, grokApprovalResponseSchema } from "./grok-approvals.js";

class GatewayError extends Error {
  constructor(message, { status, method } = {}) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
    this.method = method;
  }
}

// ponytail: fixed 30 s deadline and buffered byte cap; upgrade path is per-method budgets plus streaming reads.
const GATEWAY_TIMEOUT_MS = 30000;
export const GATEWAY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const LIST_AGENTS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const READ_ONLY_METHODS = new Set(["listAgents", "getAgentWorkflows", "getAgentTranscriptTail", "getAgentThread"]);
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
    throw error instanceof Error ? new GatewayError(error.message) : error;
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
    throw error;
  }
  assertGatewayActive(signal);
  if (!res.ok) {
    const detail = body.message || body.error || body.raw || res.statusText;
    throw new GatewayError("EnsureSandBox failed: " + res.status + " " + redactSecrets(detail), { status: res.status, method: "EnsureSandBox" });
  }
  const gatewayUrl = pick(body, "gatewayUrl", "gateway_url");
  const gatewayToken = pick(body, "gatewayToken", "gateway_token");
  if (!gatewayUrl || !gatewayToken) {
    throw new GatewayError("EnsureSandBox returned no gatewayUrl/gatewayToken. Auth may be a dashboard API key (those do not work).");
  }
  return { gatewayUrl: assertAllowedCredentialUrl(String(gatewayUrl).replace(/\/$/, ""), { kind: "gateway" }), gatewayToken: String(gatewayToken), gatewayHeaders: mergeGatewayHeaders(headersFromEnsureSandbox(body), headersFromEnv()) };
}

export async function connectGateway({ signal, appSessionOptions } = {}) {
  assertGatewayActive(signal);
  const override = gatewayOverride();
  if (override) return override;
  const fromApp = sessionFromApp(appSessionOptions);
  if (fromApp) {
    // Malformed account metadata disables reconnect, not the cached session.
    let accountKey = null;
    try { accountKey = grokBotActiveAccountKey(appSessionOptions); } catch { /* no safe reconnect identity */ }
    if (accountKey) reconnectStates.set(fromApp, { accountKey, appSessionOptions, generation: 0, pending: null });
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
    throw new GatewayError("Set CURSOR_ACCESS_TOKEN, or GROK_BOT_GATEWAY_URL + GROK_BOT_GATEWAY_TOKEN. Do not use a Cursor dashboard API key.");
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
    data = await readJson(res, maxResponseBytes ?? (method === "listAgents" ? LIST_AGENTS_MAX_RESPONSE_BYTES : GATEWAY_MAX_RESPONSE_BYTES));
  } catch (error) {
    if (!prompt) assertGatewayActive(signal);
    throw error;
  }
  if (!prompt) assertGatewayActive(signal);
  if (!res.ok) {
    if (
      !reconnected && READ_ONLY_METHODS.has(method) && reconnectState &&
      res.status === 417 &&
      res.headers.get("x-anyrun-error-source") === "anyrun-proxy" &&
      res.headers.get("x-anyrun-failure-reason") === "pod_hibernated"
    ) {
      await refreshGateway(session, reconnectState, generation, signal);
      return gatewayCall(session, method, body, { signal, reconnected: true });
    }
    const detail = data.message || data.error || data.raw || res.statusText;
    throw new GatewayError(method + " failed: " + res.status + " " + redactSecrets(String(detail).slice(0, 300)), { status: res.status, method });
  }
  return data;
}

function asRecord(agent) {
  if (!agent) return null;
  const id = agent.id || agent.agentId;
  const memberIds = agent.memberIds || agent.memberAgentIds || [];
  const notify = agent.notifyOnUpdatesEnabled ?? agent.notifyOnAgentUpdates;
  const hidden = agent.isHiddenFromSidebar ?? agent.hiddenFromSidebar;
  return {
    id,
    name: agent.name || "",
    title: agent.title || "",
    description: agent.description || "",
    avatarShape: agent.avatarShape || "",
    avatarColor: agent.avatarColor || "",
    ...(notify !== undefined ? { notifyOnAgentUpdates: Boolean(notify) } : {}),
    ...(hidden !== undefined ? { hiddenFromSidebar: Boolean(hidden) } : {}),
    ...(agent.harness ? { harness: String(agent.harness) } : {}),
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

export async function listAgents(session, { signal } = {}) {
  const data = await gatewayCall(session, "listAgents", {}, { signal });
  return unwrapList(data).map(asRecord).filter((r) => r && r.id);
}

function resolveFromList(records, ref) {
  const needle = String(ref).trim().toLowerCase();
  const byId = records.find((r) => r.id.toLowerCase() === needle);
  if (byId) return byId;
  const matches = records.filter((r) => r.name.toLowerCase() === needle || r.title.toLowerCase() === needle);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new GatewayError("No bot or group named \"" + ref + "\"");
  throw new GatewayError("Ambiguous name \"" + ref + "\"");
}

export async function resolveRef(session, ref, { signal } = {}) {
  return resolveFromList(await listAgents(session, { signal }), ref);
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

export async function updateAgent(session, ref, patch = {}) {
  const rec = await resolveRef(session, ref);
  if (patch.name !== undefined && !String(patch.name).trim()) {
    throw new GatewayError("Name cannot be blank.");
  }
  const profile = {
    name: patch.name !== undefined ? String(patch.name).trim() : rec.name,
    description: patch.description !== undefined ? String(patch.description) : rec.description,
  };
  if (patch.title !== undefined) profile.title = String(patch.title);
  if (patch.avatarShape !== undefined) profile.avatarShape = assertAvatar("shape", patch.avatarShape, AVATAR_SHAPES);
  if (patch.avatarColor !== undefined) profile.avatarColor = assertAvatar("color", patch.avatarColor, AVATAR_COLORS);
  await gatewayCall(session, "updateAgent", { id: rec.id, profile });
  if (patch.notifyOnAgentUpdates !== undefined) {
    await gatewayCall(session, "setAgentNotifyOnUpdates", { id: rec.id, isEnabled: Boolean(patch.notifyOnAgentUpdates) });
  }
  if (patch.hiddenFromSidebar !== undefined) {
    await gatewayCall(session, "setAgentHiddenFromSidebar", { id: rec.id, isHidden: Boolean(patch.hiddenFromSidebar) });
  }
  const fresh = (await listAgents(session)).find((r) => r.id === rec.id);
  return fresh || rec;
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

export async function setGroupMembers(session, groupRef, memberRefs) {
  const records = await listAgents(session);
  const group = resolveFromList(records, groupRef);
  if (!group.isGroup) throw new GatewayError(`"${group.name}" is a bot, not a group.`);
  const memberAgentIds = normalizeMemberIds(records, memberRefs);
  const data = await gatewayCall(session, "setGroupMembers", {
    id: group.id,
    memberAgentIds,
  });
  return unwrapOne(data) || { ...group, memberIds: memberAgentIds, isGroup: true };
}

export async function addGroupMember(session, groupRef, memberRef) {
  const records = await listAgents(session);
  const group = resolveFromList(records, groupRef);
  if (!group.isGroup) throw new GatewayError(`"${group.name}" is a bot, not a group.`);
  const member = resolveFromList(records, memberRef);
  const next = [...new Set([...group.memberIds, member.id])];
  return setGroupMembers(session, group.id, next);
}

export async function removeGroupMember(session, groupRef, memberRef) {
  const records = await listAgents(session);
  const group = resolveFromList(records, groupRef);
  if (!group.isGroup) throw new GatewayError(`"${group.name}" is a bot, not a group.`);
  const member = resolveFromList(records, memberRef);
  const next = group.memberIds.filter((id) => id !== member.id);
  return setGroupMembers(session, group.id, next);
}

const ACCEPTED_SERVER_DELIVERIES = new Set([
  "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_BOX",
  "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL",
  "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE",
]);

function isServerHostedSendPromptError(err) {
  if (!(err instanceof GatewayError) || err.status !== 409) return false;
  return /runs on the server|can't message it|cannot message it|update the app/i.test(err.message || "");
}

function rejectedSendError(message, { status, method, targetId, cause } = {}) {
  const err = cause instanceof Error
    ? Object.assign(new GatewayError(message, { status, method }), { cause })
    : new GatewayError(message, { status, method });
  err.delivery = "rejected";
  if (targetId != null) err.targetId = targetId;
  return err;
}

function backendCredentialsForSession(session) {
  const state = reconnectStates.get(session);
  if (state?.accountKey) {
    return loadGrokBotAppCredentials({
      ...state.appSessionOptions,
      expectedAccountKey: state.accountKey,
    });
  }
  if (state?.accessToken) {
    return { accessToken: state.accessToken };
  }
  // Explicit GROK_BOT_GATEWAY_* overrides are not bound to a Cursor account; do not
  // guess CURSOR_ACCESS_TOKEN from the environment (it may belong to another account).
  if (gatewayOverride()) return null;
  return loadGrokBotAppCredentials() || (accessTokenFromEnv() ? { accessToken: accessTokenFromEnv() } : null);
}

async function sendServerUserMessage(session, rec, body, extra = {}) {
  let creds;
  try {
    creds = backendCredentialsForSession(session);
  } catch (error) {
    throw rejectedSendError(
      "Cannot send to a server-hosted Grok Bot: " + (error instanceof Error ? error.message : String(error)),
      { status: 401, method: "SendGrokBotUserMessage", targetId: rec.id, cause: error },
    );
  }
  if (!creds?.accessToken) {
    throw rejectedSendError(
      "Cannot send to a server-hosted Grok Bot without Cursor account credentials. Sign in to the Grok Bot desktop app, or set CURSOR_ACCESS_TOKEN for a matching account (GROK_BOT_GATEWAY_URL/TOKEN alone is not enough).",
      { status: 401, method: "SendGrokBotUserMessage", targetId: rec.id },
    );
  }
  assertGatewayActive(extra.signal);
  const url = assertAllowedCredentialUrl(backendBase(), { kind: "backend" }) + "/aiserver.v1.GrokBotService/SendGrokBotUserMessage";
  const payload = {
    agentId: rec.id,
    messageId: body.clientNonce,
    text: body.prompt,
    sentAtMs: String(Date.now()),
    ...(body.replyToId ? { replyToId: body.replyToId } : {}),
  };
  let res, data;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: gatewayDeadline(undefined),
      headers: {
        ...ensureSandboxHeaders(creds.accessToken),
        ...(creds.teamId === undefined ? {} : { "x-cursor-team-id": creds.teamId }),
      },
      body: JSON.stringify(payload),
    });
    data = await readJson(res);
  } catch (err) {
    const error = err instanceof Error && !/delivery unknown/.test(err.message)
      ? Object.assign(new Error(err.message, { cause: err }), err, { name: err.name })
      : err;
    if (error && error.delivery == null) error.delivery = "unknown";
    if (error && error.targetId == null) error.targetId = rec.id;
    if (error !== err) error.message += " (delivery unknown; check the thread before resending)";
    throw error;
  }
  if (!res.ok) {
    const detail = data.message || data.error || data.raw || res.statusText;
    const err = new GatewayError("SendGrokBotUserMessage failed: " + res.status + " " + redactSecrets(String(detail).slice(0, 300)), {
      status: res.status,
      method: "SendGrokBotUserMessage",
    });
    err.delivery = res.status < 500 ? "rejected" : "unknown";
    err.targetId = rec.id;
    throw err;
  }
  if (data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED") {
    const detail = data.refusal?.message || data.refusal?.reason || "Message refused by server";
    throw rejectedSendError("SendGrokBotUserMessage refused: " + redactSecrets(String(detail).slice(0, 300)), {
      status: 409,
      method: "SendGrokBotUserMessage",
      targetId: rec.id,
    });
  }
  const accepted = ACCEPTED_SERVER_DELIVERIES.has(data.delivery) || data.dispatched === true;
  // Prefer a transcript entry id when the gateway can see it. SendGrokBotUserMessage uses the
  // clientNonce as its server-side messageId, so fall back to that nonce only after acceptance.
  let messageId = null;
  if (accepted) {
    messageId = await transcriptEntryIdForNonce(session, rec.id, body.clientNonce, extra.signal);
    if (!messageId) messageId = body.clientNonce;
  }
  return {
    target: rec,
    result: data && typeof data === "object" ? data : {},
    delivery: accepted ? "accepted" : "unknown",
    ...(messageId ? { messageId } : {}),
  };
}

export async function sendPrompt(session, ref, prompt, extra = {}) {
  assertGatewayActive(extra.signal);
  const rec = await resolveRef(session, ref, { signal: extra.signal });
  const body = {
    agentId: rec.id,
    prompt,
    clientNonce: extra.clientNonce || randomUUID(),
  };
  if (extra.replyToId) body.replyToId = extra.replyToId;
  if (rec.harness === "temporal") {
    return sendServerUserMessage(session, rec, body, extra);
  }
  let data;
  try {
    data = await gatewayCall(session, "sendPrompt", body, { signal: extra.signal });
  } catch (err) {
    // Only retry through the backend when the box explicitly says the bot is server-hosted.
    // Other 409s (busy, duplicate, policy) must not cause a second delivery.
    if (isServerHostedSendPromptError(err)) {
      return sendServerUserMessage(session, rec, body, extra);
    }
    // Delivery states: the server answered no (rejected) vs the request may have landed (unknown).
    // Never retry an unknown delivery blindly; read the thread first.
    const delivery = err?.delivery ?? (err instanceof GatewayError && err.status != null && err.status < 500 ? "rejected" : "unknown");
    const error = delivery === "unknown" && err instanceof Error && !/delivery unknown/.test(err.message)
      ? Object.assign(new Error(err.message, { cause: err }), err, { name: err.name })
      : err;
    if (error && error.delivery == null) error.delivery = delivery;
    if (error && error.targetId == null) error.targetId = rec.id;
    if (error !== err) error.message += " (delivery unknown; check the thread before resending)";
    throw error;
  }
  let messageId = data && typeof data === "object" && typeof data.messageId === "string" ? data.messageId : null;
  // Current Grok Bot gateways answer `{ accepted: true }` without a messageId. A bare flag is not a
  // receipt, so look for our clientNonce in the transcript tail and use that entry's id instead.
  if (!messageId && data && typeof data === "object" && data.accepted === true) {
    messageId = await transcriptEntryIdForNonce(session, rec.id, body.clientNonce, extra.signal);
  }
  // Only a confirmed receipt counts as accepted; anything else is unknown, never a silent accept.
  // ponytail: full send/execution correlation envelope stays in #37.
  return { target: rec, result: data && typeof data === "object" ? data : {}, delivery: messageId ? "accepted" : "unknown", ...(messageId ? { messageId } : {}) };
}

// Best effort: any failure leaves the send `unknown` rather than throwing after the prompt left.
async function transcriptEntryIdForNonce(session, agentId, clientNonce, signal) {
  try {
    const data = await gatewayCall(session, "getAgentTranscriptTail", { id: agentId, limit: 20 }, { signal });
    const entries = data && Array.isArray(data.entries) ? data.entries : [];
    const hit = entries.find((e) => e && e.clientNonce === clientNonce && typeof e.id === "string" && e.id);
    return hit ? hit.id : null;
  } catch {
    return null;
  }
}

export async function getTranscriptTail(session, ref, limit = 40) {
  const rec = await resolveRef(session, ref);
  const bounded = Math.min(Math.max(Math.trunc(limit) || 40, 1), 200);
  const data = await gatewayCall(session, "getAgentTranscriptTail", { id: rec.id, limit: bounded });
  return { target: rec, transcript: data };
}

export async function getThread(session, ref, rootId) {
  const rec = await resolveRef(session, ref);
  const data = await gatewayCall(session, "getAgentThread", { id: rec.id, rootId });
  return { target: rec, thread: data };
}

export async function listGrokApprovals(session, ref) {
  const { target, transcript } = await getTranscriptTail(session, ref, 200);
  if (!Array.isArray(transcript?.entries) || transcript.entries.length > 200) throw new GatewayError("Invalid approval transcript coverage");
  return {
    target: { id: target.id, name: target.name },
    approvals: transcript.entries.map(grokApproval).filter(Boolean),
    coverage: "Latest 200 transcript entries only; older requests require the owning Grok UI.",
  };
}

export async function respondGrokApproval(session, ref, input) {
  const { entryId, requestId, decision } = grokApprovalResponseSchema.parse({ ...input, target: ref });
  const { target, approvals } = await listGrokApprovals(session, ref);
  const matches = approvals.filter(card => card.entryId === entryId && card.requestId === requestId);
  if (matches.length !== 1) throw new GatewayError("Stale, foreign or unsupported Grok approval; refresh pending requests or use the owning Grok UI");
  const approval = matches[0];
  if (decision === "accept" && approval.truncated) throw new GatewayError("Approval details are truncated; acceptance requires the owning Grok UI");
  const local = approval.type === "local-tool-permission";
  await gatewayCall(session, local ? "resolveLocalToolPermission" : "resolveAutoReviewApproval", {
    agentId: target.id, entryId, requestId,
    resolution: local ? (decision === "accept" ? "allow-once" : "deny") : (decision === "accept" ? "approved" : "denied"),
  });
  return { target, entryId, requestId, decision, delivery: "accepted" };
}
