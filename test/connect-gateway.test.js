import crypto from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { GATEWAY_DESCRIPTOR_TTL_MS, grokBotGatewayDescriptorPath } from "../src/core/app-session.js";
import { connectGateway, hasGatewayAuth, listAgents, probeGateway } from "../src/core/gateway.js";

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

function encryptLinuxBasicText(value) {
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
  return Buffer.concat([Buffer.from("v10"), cipher.update(value, "utf8"), cipher.final()]).toString("base64");
}

function writeLinuxCredentials(configDir, accountKey = "acct-1", accessToken = "desktop-token", teamId = "42") {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "sand-secrets.json"),
    JSON.stringify({
      version: 1,
      "cursor-accounts": JSON.stringify({
        active: accountKey,
        accounts: {
          [accountKey]: {
            "cursor-access-token": encryptLinuxBasicText(accessToken),
            ...(teamId ? { "cursor-selected-team-id": encryptLinuxBasicText(teamId) } : {}),
          },
        },
      }),
    }),
  );
}

test("EMPTY_ENTRIES and expired descriptors fall back to sand-secrets.json EnsureSandBox reconnect", async (t) => {
  const scenarios = [
    {
      name: "EMPTY_ENTRIES",
      wrapped: { version: 4, entries: {} },
    },
    {
      name: "savedAtMs TTL expired",
      wrapped: {
        version: 4,
        entries: {
          "acct-1": {
            savedAtMs: Date.now() - GATEWAY_DESCRIPTOR_TTL_MS - 60_000,
            encrypted: encryptLinuxBasicText(JSON.stringify({ baseUrl: "http://127.0.0.1:1399", token: "stale" })),
          },
        },
      },
    },
    {
      name: "authorizationRefreshAtMs elapsed",
      wrapped: {
        version: 4,
        entries: {
          "acct-1": {
            savedAtMs: Date.now() - 1_000,
            encrypted: encryptLinuxBasicText(
              JSON.stringify({
                baseUrl: "http://127.0.0.1:1399",
                token: "stale",
                authorizationRefreshAtMs: Date.now() - 500,
              }),
            ),
          },
        },
      },
    },
  ];

  for (const s of scenarios) {
    const home = mkdtempSync(join(tmpdir(), "gbot-heal-"));
    const configDir = join(home, ".config/Grok Bot");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "gateway-descriptor.json"), JSON.stringify(s.wrapped));
    writeLinuxCredentials(configDir);

    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      calls.push({ url: String(url), headers: options.headers });
      return new Response(
        JSON.stringify({ gatewayUrl: "http://127.0.0.1:1345", gatewayToken: "healed-token" }),
        { status: 200 },
      );
    });

    await withEnv(
      {
        GROK_BOT_TEST: "1",
        CURSOR_ACCESS_TOKEN: null,
        CURSOR_API_BASE_URL: "http://127.0.0.1:1340",
        GROK_BOT_GATEWAY_URL: null,
        GROK_BOT_GATEWAY_TOKEN: null,
      },
      async () => {
        const session = await connectGateway({
          appSessionOptions: { platform: "linux", home, env: { XDG_CONFIG_HOME: join(home, ".config") } },
        });
        assert.equal(session.gatewayUrl, "http://127.0.0.1:1345", s.name);
        assert.equal(session.gatewayToken, "healed-token", s.name);
        assert.equal(calls.length, 1, s.name);
        assert.match(calls[0].url, /EnsureSandBox/, s.name);
        assert.equal(calls[0].headers.authorization, "Bearer desktop-token", s.name);
        assert.equal(calls[0].headers["x-cursor-team-id"], "42", s.name);
      },
    );
  }
});

test("expired descriptor without sand-secrets or CURSOR_ACCESS_TOKEN surfaces descriptor-expired error", async () => {
  const home = mkdtempSync(join(tmpdir(), "gbot-expired-no-creds-"));
  const configDir = join(home, ".config/Grok Bot");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "gateway-descriptor.json"),
    JSON.stringify({
      version: 4,
      entries: {
        primary: {
          savedAtMs: Date.now() - GATEWAY_DESCRIPTOR_TTL_MS - 10_000,
          encrypted: encryptLinuxBasicText(JSON.stringify({ baseUrl: "http://127.0.0.1:1399", token: "stale" })),
        },
      },
    }),
  );

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      CURSOR_ACCESS_TOKEN: null,
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
    },
    async () => {
      await assert.rejects(
        connectGateway({
          appSessionOptions: { platform: "linux", home, env: { XDG_CONFIG_HOME: join(home, ".config") } },
        }),
        (error) => {
          assert.equal(error.name, "GatewayError");
          assert.equal(error.code, "EXPIRED_DESCRIPTOR");
          assert.equal(error.reason, "descriptor-expired");
          assert.match(error.hint, /stale\/expired/i);
          return true;
        },
      );
    },
  );
});

test("probeGateway runs read-only /health and listAgents checks with harness counts", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    seen.push({ url: String(url), method: options.method });
    if (String(url).endsWith("/health")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(url).endsWith("/api/listAgents")) {
      return new Response(
        JSON.stringify({
          agents: [
            { id: "b1", name: "BoxBot", harness: "box" },
            { id: "b2", name: "TemporalBot", harness: "temporal" },
            { id: "g1", name: "Team", isGroup: true, memberIds: ["b1", "b2"] },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      GROK_BOT_GATEWAY_URL: "http://127.0.0.1:1341",
      GROK_BOT_GATEWAY_TOKEN: "probe-secret-token",
    },
    async () => {
      const result = await probeGateway();
      assert.equal(result.ok, true);
      assert.equal(result.connected, true);
      assert.equal(result.health.ok, true);
      assert.equal(result.health.status, 200);
      assert.equal(result.listAgents.ok, true);
      assert.equal(result.listAgents.total, 3);
      assert.equal(result.listAgents.bots, 2);
      assert.equal(result.listAgents.groups, 1);
      assert.deepEqual(result.listAgents.harnesses, { box: 1, temporal: 1 });
      assert.equal(JSON.stringify(result).includes("probe-secret-token"), false);
    },
  );
  assert.deepEqual(
    seen.map((s) => `${s.method} ${new URL(s.url).pathname}`),
    ["GET /health", "POST /api/listAgents"],
  );
});

test("connectGateway forwards EnsureSandBox gatewayPortToken as x-anyrun-port-token on subsequent calls", async (t) => {
  const seenHeaders = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const u = String(url);
    if (u.endsWith("/EnsureSandBox")) {
      return new Response(
        JSON.stringify({
          gatewayUrl: "http://127.0.0.1:1348",
          gatewayToken: "gw-token-port",
          gatewayHeaders: { "X-Anyrun-Network-Token": "net-token-port" },
          gatewayPortToken: "port-token-xyz",
        }),
        { status: 200 },
      );
    }
    seenHeaders.push(options.headers);
    return new Response(JSON.stringify({ agents: [{ id: "b1", name: "Bot" }] }), { status: 200 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      CURSOR_ACCESS_TOKEN: "test-access-token",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1340",
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      GROK_BOT_GATEWAY_HEADERS: null,
    },
    async () => {
      const session = await connectGateway();
      assert.equal(session.gatewayHeaders["x-anyrun-network-token"], "net-token-port");
      assert.equal(session.gatewayHeaders["x-anyrun-port-token"], "port-token-xyz");
      const agents = await listAgents(session);
      assert.equal(agents.length, 1);
      assert.equal(seenHeaders[0]["x-anyrun-port-token"], "port-token-xyz");
      assert.equal(seenHeaders[0]["x-anyrun-network-token"], "net-token-port");
    },
  );
});

test("fetch failed preserves err.cause, step name, host, and redacted cause summary across EnsureSandBox, gatewayCall, and probeGateway", async (t) => {
  const rootCause = Object.assign(
    new Error("connect timeout with x-anyrun-port-token=secret-port-leak"),
    { code: "UND_ERR_CONNECT_TIMEOUT" },
  );
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", { cause: rootCause });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      CURSOR_ACCESS_TOKEN: "test-access-token",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1340",
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
    },
    async () => {
      await assert.rejects(connectGateway(), (err) => {
        assert.equal(err.name, "GatewayError");
        assert.equal(err.method, "EnsureSandBox");
        assert.equal(err.reason, "network-error");
        assert.equal(err.code, "UND_ERR_CONNECT_TIMEOUT");
        assert.equal(err.cause, rootCause);
        assert.match(err.causeSummary, /UND_ERR_CONNECT_TIMEOUT/);
        assert.match(err.message, /EnsureSandBox \(127\.0\.0\.1:1340\) failed: fetch failed/);
        assert.match(err.message, /UND_ERR_CONNECT_TIMEOUT/);
        assert.match(err.hint, /EnsureSandBox.*UND_ERR_CONNECT_TIMEOUT/);
        assert.equal(err.message.includes("secret-port-leak"), false);
        assert.equal(err.causeSummary.includes("secret-port-leak"), false);
        return true;
      });
    },
  );

  const session = { gatewayUrl: "http://127.0.0.1:1341", gatewayToken: "tok" };
  await assert.rejects(listAgents(session), (err) => {
    assert.equal(err.name, "GatewayError");
    assert.equal(err.method, "listAgents");
    assert.equal(err.reason, "network-error");
    assert.equal(err.code, "UND_ERR_CONNECT_TIMEOUT");
    assert.equal(err.cause, rootCause);
    assert.match(err.message, /listAgents \(127\.0\.0\.1:1341\) failed: fetch failed/);
    return true;
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      GROK_BOT_GATEWAY_URL: "http://127.0.0.1:1341",
      GROK_BOT_GATEWAY_TOKEN: "tok",
    },
    async () => {
      const probe = await probeGateway();
      assert.equal(probe.ok, false);
      assert.equal(probe.health.ok, false);
      assert.equal(probe.health.reason, "network-error");
      assert.equal(probe.health.code, "UND_ERR_CONNECT_TIMEOUT");
      assert.match(probe.health.causeSummary, /UND_ERR_CONNECT_TIMEOUT/);
      assert.equal(probe.listAgents.ok, false);
      assert.equal(probe.listAgents.reason, "network-error");
      assert.equal(probe.listAgents.code, "UND_ERR_CONNECT_TIMEOUT");
      assert.match(probe.listAgents.causeSummary, /UND_ERR_CONNECT_TIMEOUT/);
    },
  );
});
