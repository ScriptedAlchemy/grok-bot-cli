import { grokBotAppVersion } from "./app-session.js";

export function normalizeHeaderMap(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value == null || value === "") continue;
    out[String(key).toLowerCase()] = String(value);
  }
  return out;
}

export function parseGatewayHeaders(raw) {
  if (raw == null || String(raw).trim() === "") return {};
  const parsed = JSON.parse(String(raw));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("GROK_BOT_GATEWAY_HEADERS must be a JSON object");
  }
  return normalizeHeaderMap(parsed);
}

function firstHeaderToken(...values) {
  for (const value of values) {
    if (value == null) continue;
    const str = String(value).trim();
    if (str) return str;
  }
  return "";
}

export function headersFromEnsureSandbox(body) {
  if (!body || typeof body !== "object") return {};
  const mapped = normalizeHeaderMap(body.gatewayHeaders || body.gateway_headers);
  const networkToken = firstHeaderToken(
    body.anyrunNetworkToken,
    body.anyrun_network_token,
    body.networkToken,
  );
  if (networkToken && !mapped["x-anyrun-network-token"]) {
    mapped["x-anyrun-network-token"] = networkToken;
  }
  const portToken = firstHeaderToken(
    body.gatewayPortToken,
    body.gateway_port_token,
    body.anyrunPortToken,
    body.anyrun_port_token,
  );
  if (portToken && !mapped["x-anyrun-port-token"]) {
    mapped["x-anyrun-port-token"] = portToken;
  }
  return mapped;
}

export function headersFromEnv() {
  return parseGatewayHeaders(process.env.GROK_BOT_GATEWAY_HEADERS);
}

export function mergeGatewayHeaders(sessionHeaders, envHeaders) {
  return { ...(sessionHeaders || {}), ...(envHeaders || {}) };
}

export function requestHeaders(session) {
  return {
    "content-type": "application/json",
    authorization: "Bearer " + session.gatewayToken,
    ...(session.gatewayHeaders || {}),
  };
}

export function ensureSandboxHeaders(accessToken, appSessionOptions) {
  return {
    "content-type": "application/json",
    "connect-protocol-version": "1",
    authorization: "Bearer " + accessToken,
    "x-cursor-client-type": "sand",
    "x-cursor-client-version": process.env.SAND_CLIENT_VERSION || grokBotAppVersion(appSessionOptions) || "0.20.0",
    "x-sand-box-namespace": process.env.SAND_BOX_NAMESPACE || "prod",
  };
}

export function backendRpcHeaders(accessToken, { teamId, appSessionOptions, timeZone, requestId } = {}) {
  const headers = {
    ...ensureSandboxHeaders(accessToken, appSessionOptions),
    "x-cursor-client-os": process.platform,
    "x-cursor-client-source": "sand-desktop",
  };
  if (teamId !== undefined) headers["x-cursor-team-id"] = String(teamId);
  if (timeZone) headers["x-cursor-timezone"] = String(timeZone);
  if (requestId) headers["x-request-id"] = String(requestId);
  return headers;
}
