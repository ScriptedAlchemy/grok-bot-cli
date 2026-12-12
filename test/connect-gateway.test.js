import crypto from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { grokBotGatewayDescriptorPath } from "../src/core/app-session.js";
import { connectGateway, hasGatewayAuth, listAgents } from "../src/core/gateway.js";

async function withEnv(values, fn) {
  const prev = {};
  for (const key of Object.keys(values)) {
    prev[key] = process.env[key];
    const v = values[key];
    if (v == null) delete process.env[key];
    else process.env[key] = v;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

function writeBrokenAppSession() {
  const home = mkdtempSync(join(tmpdir(), "gbot-connect-home-"));
  const env =
    process.platform === "linux"
      ? { XDG_CONFIG_HOME: join(home, ".config") }
      : process.platform === "win32"
        ? { APPDATA: join(home, "AppData/Roaming") }
        : {};
  const descriptorPath = grokBotGatewayDescriptorPath(home, process.platform, {
    ...process.env,
    ...env,
    HOME: home,
  });
  mkdirSync(dirname(descriptorPath), { recursive: true });
  // Present but unusable — empty v2 entries (and no Local State on Windows).
  writeFileSync(descriptorPath, JSON.stringify({ version: 2, entries: {} }));
  return { home, env };
}

test("unusable app session falls through to CURSOR_ACCESS_TOKEN EnsureSandBox", async (t) => {
  if (!["darwin", "linux", "win32"].includes(process.platform)) {
    t.skip("app session platforms only");
    return;
  }

  const { home, env } = writeBrokenAppSession();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: String(url), body: options.body });
    return new Response(
      JSON.stringify({
        gatewayUrl: "http://127.0.0.1:1341",
        gatewayToken: "from-ensure",
      }),
      { status: 200 },
    );
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      HOME: home,
      USERPROFILE: home,
      CURSOR_ACCESS_TOKEN: "cursor-access-token",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1340",
      SAND_BACKEND_URL: "https://ignored.invalid",
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      GROK_BOT_ALLOW_ANY_GATEWAY: null,
      GROK_BOT_ALLOW_LOCAL_GATEWAY: null,
      ...env,
    },
    async () => {
      const session = await connectGateway();
      assert.equal(session.gatewayUrl, "http://127.0.0.1:1341");
      assert.equal(session.gatewayToken, "from-ensure");
      assert.equal(calls.length, 1);
      assert.match(calls[0].url, /EnsureSandBox/);
    },
  );
});

test("removed token and gateway env aliases do not select gateway auth", async () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-connect-alias-home-"));
  await withEnv(
    {
      GROK_BOT_TEST: "1",
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      APPDATA: join(home, "AppData/Roaming"),
      CURSOR_ACCESS_TOKEN: null,
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      GROK_BOT_ACCESS_TOKEN: "removed",
      SAND_ACCESS_TOKEN: "removed",
      SAND_HOST_GATEWAY_URL: "http://127.0.0.1:1340",
      SAND_HOST_GATEWAY_TOKEN: "removed",
      SAND_GATEWAY_TOKEN: "removed",
    },
    () => assert.equal(hasGatewayAuth(), false),
  );
});

test("unusable app session without access token surfaces the session error", async (t) => {
  if (!["darwin", "linux", "win32"].includes(process.platform)) {
    t.skip("app session platforms only");
    return;
  }

  const { home, env } = writeBrokenAppSession();
  await withEnv(
    {
      GROK_BOT_TEST: "1",
      HOME: home,
      USERPROFILE: home,
      CURSOR_ACCESS_TOKEN: null,
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      ...env,
    },
    async () => {
      await assert.rejects(
        connectGateway(),
        (error) => {
          assert.equal(error.name, "GatewayError");
          assert.equal(error.code, "EMPTY_ENTRIES");
          assert.equal(error.reason, "descriptor-unusable");
          assert.match(error.hint, /box sleeps|gateway-descriptor\.json/i);
          assert.match(error.message, /no saved gateway entries/i);
          return true;
        },
      );
    },
  );
});


test("missing descriptor connects through active desktop credentials", async t => {
  if (process.platform !== "darwin") return t.skip("macOS keychain integration fixture");
  const home = mkdtempSync(join(tmpdir(), "gbot-reconnect-"));
  const dir = join(home, "Library/Application Support/Grok Bot");
  mkdirSync(dir, { recursive: true });
  const encrypt = value => {
    const key = crypto.pbkdf2Sync("fixture-password", "saltysalt", 1003, 16, "sha1");
    const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
    return Buffer.concat([Buffer.from("v10"), cipher.update(value), cipher.final()]).toString("base64");
  };
  writeFileSync(join(dir, "sand-secrets.json"), JSON.stringify({ version: 1,
    "cursor-accounts": JSON.stringify({ active: "selected", accounts: {
      selected: { "cursor-access-token": encrypt("selected-token"), "cursor-selected-team-id": encrypt("42") },
      inactive: { "cursor-access-token": encrypt("wrong-token") },
    } }),
  }));
  const originalExec = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (file, ...args) => file === "/usr/bin/security" ? "fixture-password" : originalExec(file, ...args));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(String(url), "http://127.0.0.1:1340/aiserver.v1.GrokBotService/EnsureSandBox");
    assert.equal(options.headers.authorization, "Bearer selected-token");
    assert.equal(options.headers["x-cursor-team-id"], "42");
    assert.equal(options.redirect, "error");
    assert.equal(options.body, "{}");
    return new Response(JSON.stringify({ gatewayUrl: "http://127.0.0.1:1341", gatewayToken: "fresh-route" }));
  });
  await withEnv({ GROK_BOT_TEST: "1", HOME: home, CURSOR_ACCESS_TOKEN: null, CURSOR_API_BASE_URL: "http://127.0.0.1:1340",
    GROK_BOT_GATEWAY_URL: null, GROK_BOT_GATEWAY_TOKEN: null }, async () => {
    assert.equal(hasGatewayAuth(), true);
    const session = await connectGateway();
    assert.equal(session.gatewayToken, "fresh-route");
    assert.equal(calls, 1);
  });
});

test("connectGateway classifies missing descriptor/auth with actionable hint", async () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-no-auth-"));
  await withEnv({
    GROK_BOT_TEST: "1",
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    APPDATA: join(home, "AppData/Roaming"),
    CURSOR_ACCESS_TOKEN: null,
    GROK_BOT_GATEWAY_URL: null,
    GROK_BOT_GATEWAY_TOKEN: null,
  }, async () => {
    await assert.rejects(connectGateway(), (error) => {
      assert.equal(error.name, "GatewayError");
      assert.equal(error.code, "MISSING_DESCRIPTOR");
      assert.equal(error.reason, "descriptor-missing");
      assert.match(error.hint, /gbot doctor/i);
      return true;
    });
  });
});

test("connectGateway classifies unsupported descriptor version with upgrade hint", async (t) => {
  if (!["darwin", "linux", "win32"].includes(process.platform)) {
    t.skip("app session platforms only");
    return;
  }
  const home = mkdtempSync(join(tmpdir(), "gbot-v5-connect-"));
  const env = process.platform === "linux"
    ? { XDG_CONFIG_HOME: join(home, ".config") }
    : process.platform === "win32"
      ? { APPDATA: join(home, "AppData/Roaming") }
      : {};
  const descriptorPath = grokBotGatewayDescriptorPath(home, process.platform, { ...process.env, ...env, HOME: home });
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(descriptorPath, JSON.stringify({ version: 5, entries: {} }));
  await withEnv({
    GROK_BOT_TEST: "1",
    HOME: home,
    USERPROFILE: home,
    CURSOR_ACCESS_TOKEN: null,
    GROK_BOT_GATEWAY_URL: null,
    GROK_BOT_GATEWAY_TOKEN: null,
    ...env,
  }, async () => {
    await assert.rejects(connectGateway(), (error) => {
      assert.equal(error.name, "GatewayError");
      assert.equal(error.code, "UNSUPPORTED_VERSION");
      assert.equal(error.reason, "descriptor-unsupported-version");
      assert.match(error.hint, /Upgrade grok-bot-cli/i);
      return true;
    });
  });
});

test("gatewayCall classifies HTTP 404, 401/403, 417 pod_hibernated, and 500 with actionable hints", async (t) => {
  const session = { gatewayUrl: "http://127.0.0.1:1340", gatewayToken: "test-token" };
  const cases = [
    { status: 404, headers: {}, body: { message: "Not Found" }, reason: "gateway-not-found", hintRe: /stale cached gateway route|box slept/i },
    { status: 401, headers: {}, body: { message: "Unauthorized" }, reason: "auth-failed", hintRe: /credentials were rejected|gbot doctor/i },
    { status: 403, headers: {}, body: { message: "Forbidden" }, reason: "auth-failed", hintRe: /credentials were rejected|gbot doctor/i },
    {
      status: 409,
      headers: {},
      body: { message: "This Bot runs on the server, and this version of the app can't message it. Update the app and try again." },
      reason: "server-bot-unsupported",
      hintRe: /runs on the server.*Update the Grok Bot desktop app/i,
    },
    {
      status: 409,
      headers: {},
      body: { message: "duplicate conflict" },
      reason: "gateway-conflict",
      hintRe: /HTTP 409 Conflict/i,
    },
    {
      status: 417,
      headers: { "x-anyrun-error-source": "anyrun-proxy", "x-anyrun-failure-reason": "pod_hibernated" },
      body: { message: "hibernated" },
      reason: "gateway-hibernated",
      hintRe: /hibernated.*wake the box/i,
    },
    { status: 503, headers: {}, body: { message: "Unavailable" }, reason: "gateway-unavailable", hintRe: /server error|gbot doctor/i },
  ];
  for (const c of cases) {
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(c.body), { status: c.status, headers: c.headers }));
    await assert.rejects(listAgents(session), (error) => {
      assert.equal(error.name, "GatewayError");
      assert.equal(error.status, c.status);
      assert.equal(error.method, "listAgents");
      assert.equal(error.reason, c.reason);
      assert.match(error.hint, c.hintRe);
      assert.match(error.message, new RegExp(`listAgents failed: ${c.status}`));
      return true;
    });
  }
});
