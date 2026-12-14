import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { GATEWAY_DESCRIPTOR_TTL_MS, grokBotGatewayDescriptorPath } from "../src/core/app-session.js";

const execFileAsync = promisify(execFile);

const CLI = fileURLToPath(new URL("../dist/bin/gbot.mjs", import.meta.url));

function cleanDoctorEnv(fixtureHome, extra = {}) {
  const env = {
    ...process.env,
    HOME: fixtureHome,
    USERPROFILE: fixtureHome,
    APPDATA: join(fixtureHome, "AppData/Roaming"),
  };
  for (const name of [
    "XDG_CONFIG_HOME",
    "CURSOR_ACCESS_TOKEN",
    "GROK_BOT_GATEWAY_URL",
    "GROK_BOT_GATEWAY_TOKEN",
  ]) delete env[name];
  return { ...env, ...extra };
}

function runDoctor(env, args = ["doctor", "--json"]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env,
    timeout: 20_000,
    windowsHide: true,
  });
}

function encryptLinuxV10(clear) {
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
  return Buffer.concat([Buffer.from("v10", "latin1"), cipher.update(clear, "utf8"), cipher.final()]).toString("base64");
}

for (const version of [2, 3, 4]) {
  test(`doctor reports an unusable version ${version} app session with version, entryCount, and hint`, {
    skip: !["darwin", "linux", "win32"].includes(process.platform) && "Unsupported app-session platform",
  }, () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), "gbot-doctor-home-"));
    const env = cleanDoctorEnv(fixtureHome);
    const descriptorPath = grokBotGatewayDescriptorPath(fixtureHome, process.platform, env);
    mkdirSync(dirname(descriptorPath), { recursive: true });
    writeFileSync(descriptorPath, JSON.stringify({ version, entries: {} }));

    const result = runDoctor(env);

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.grokBotAppSession.present, true);
    assert.equal(payload.grokBotAppSession.usable, false);
    assert.equal(payload.grokBotAppSession.path, descriptorPath);
    assert.equal(payload.grokBotAppSession.version, version);
    assert.equal(payload.grokBotAppSession.entryCount, 0);
    assert.equal(payload.grokBotAppSession.code, "EMPTY_ENTRIES");
    assert.equal(payload.grokBotAppSession.error, "Grok Bot gateway descriptor has no saved gateway entries.");
    assert.match(payload.grokBotAppSession.hint, /box sleeps|gateway-descriptor\.json/i);
    assert.equal(payload.grokBotAppCredentials.present, false);
    assert.equal(payload.grokBotAppCredentials.code, "MISSING_CREDENTIALS_FILE");
    assert.equal(payload.authSources.active, "none");
  });
}

test("doctor classifies missing descriptor and reports active account credentials fallback", {
  skip: !["darwin", "linux", "win32"].includes(process.platform) && "Unsupported app-session platform",
}, () => {
  const fixtureHome = mkdtempSync(join(tmpdir(), "gbot-doctor-missing-"));
  const env = cleanDoctorEnv(fixtureHome);
  const descriptorPath = grokBotGatewayDescriptorPath(fixtureHome, process.platform, env);
  const appDir = dirname(descriptorPath);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "desktop-status.json"), JSON.stringify({ appVersion: "1.11.0" }));
  writeFileSync(join(appDir, "sand-secrets.json"), JSON.stringify({
    version: 1,
    "cursor-accounts": JSON.stringify({
      active: "acct-1",
      accounts: {
        "acct-1": { "cursor-access-token": encryptLinuxV10("fake-access-token") },
      },
    }),
  }));

  const jsonRes = runDoctor(env, ["doctor", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.gatewayAuthPresent, true);
  assert.equal(payload.appVersion, "1.11.0");
  assert.equal(payload.grokBotAppSession.present, false);
  assert.equal(payload.grokBotAppSession.code, "MISSING_DESCRIPTOR");
  assert.equal(payload.grokBotAppCredentials.present, true);
  assert.equal(payload.grokBotAppCredentials.usable, true);
  assert.equal(payload.authSources.active, "app-credentials");
  assert.equal(jsonRes.stdout.includes("fake-access-token"), false);
  assert.equal(jsonRes.stdout.includes("acct-1"), false);

  const textRes = runDoctor(env, ["doctor"]);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /active: app-credentials/);
  assert.match(textRes.stdout, /MISSING_DESCRIPTOR/);
  assert.match(textRes.stdout, /Grok Bot app version: 1\.11\.0/);
});

test("doctor reports usable v4 descriptor savedAt timestamp and version on Linux", {
  skip: process.platform !== "linux" && "Linux basic_text v10 fixture",
}, () => {
  const fixtureHome = mkdtempSync(join(tmpdir(), "gbot-doctor-v4-"));
  const env = cleanDoctorEnv(fixtureHome);
  const descriptorPath = grokBotGatewayDescriptorPath(fixtureHome, "linux", env);
  mkdirSync(dirname(descriptorPath), { recursive: true });
  const savedAtMs = Date.now() - 60_000;
  const encrypted = encryptLinuxV10(JSON.stringify({
    baseUrl: "https://box.cursorvm.com",
    token: "super-secret-gateway-token",
    headers: { "x-anyrun-network-token": "secret-route" },
  }));
  writeFileSync(descriptorPath, JSON.stringify({
    version: 4,
    entries: { primary: { encrypted, savedAtMs } },
  }));

  const jsonRes = runDoctor(env, ["doctor", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.grokBotAppSession.present, true);
  assert.equal(payload.grokBotAppSession.usable, true);
  assert.equal(payload.grokBotAppSession.version, 4);
  assert.equal(payload.grokBotAppSession.entryCount, 1);
  assert.equal(payload.grokBotAppSession.savedAtMs, savedAtMs);
  assert.equal(payload.grokBotAppSession.savedAt, new Date(savedAtMs).toISOString());
  assert.equal(payload.authSources.active, "app-session");
  assert.equal(jsonRes.stdout.includes("super-secret-gateway-token"), false);
  assert.equal(jsonRes.stdout.includes("secret-route"), false);

  const textRes = runDoctor(env, ["doctor"]);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /Grok Bot app session: usable \(v4, saved /);
});

test("doctor reports unsupported descriptor version 5 with upgrade hint", {
  skip: !["darwin", "linux", "win32"].includes(process.platform) && "Unsupported app-session platform",
}, () => {
  const fixtureHome = mkdtempSync(join(tmpdir(), "gbot-doctor-v5-"));
  const env = cleanDoctorEnv(fixtureHome);
  const descriptorPath = grokBotGatewayDescriptorPath(fixtureHome, process.platform, env);
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(descriptorPath, JSON.stringify({ version: 5, entries: {} }));

  const result = runDoctor(env);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.grokBotAppSession.code, "UNSUPPORTED_VERSION");
  assert.equal(payload.grokBotAppSession.version, 5);
  assert.match(payload.grokBotAppSession.hint, /Upgrade grok-bot-cli/i);
});

test("doctor reports stale/expired descriptor and active app-credentials fallback when sand-secrets.json is usable", {
  skip: process.platform !== "linux" && "Linux basic_text v10 fixture",
}, () => {
  const fixtureHome = mkdtempSync(join(tmpdir(), "gbot-doctor-stale-"));
  const env = cleanDoctorEnv(fixtureHome);
  const descriptorPath = grokBotGatewayDescriptorPath(fixtureHome, "linux", env);
  const appDir = dirname(descriptorPath);
  mkdirSync(appDir, { recursive: true });
  const staleSavedAtMs = Date.now() - GATEWAY_DESCRIPTOR_TTL_MS - 60_000;
  writeFileSync(descriptorPath, JSON.stringify({
    version: 4,
    entries: {
      "acct-1": {
        savedAtMs: staleSavedAtMs,
        encrypted: encryptLinuxV10(JSON.stringify({ baseUrl: "https://box.cursorvm.com", token: "stale-tok" })),
      },
    },
  }));
  writeFileSync(join(appDir, "sand-secrets.json"), JSON.stringify({
    version: 1,
    "cursor-accounts": JSON.stringify({
      active: "acct-1",
      accounts: { "acct-1": { "cursor-access-token": encryptLinuxV10("acct-tok") } },
    }),
  }));

  const jsonRes = runDoctor(env, ["doctor", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.grokBotAppSession.usable, false);
  assert.equal(payload.grokBotAppSession.stale, true);
  assert.equal(payload.grokBotAppSession.code, "EXPIRED_DESCRIPTOR");
  assert.equal(payload.grokBotAppCredentials.usable, true);
  assert.equal(payload.authSources.active, "app-credentials");

  const textRes = runDoctor(env, ["doctor"]);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /EXPIRED_DESCRIPTOR/);
  assert.match(textRes.stdout, /stale/);
  assert.match(textRes.stdout, /active: app-credentials/);
});

test("doctor --probe checks live /health and listAgents read-only and reports harness breakdown", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/api/listAgents") {
      res.end(JSON.stringify({
        agents: [
          { id: "bot-1", name: "Grok Bot", harness: "temporal" },
          { id: "bot-2", name: "Builder", harness: "box" },
          { id: "grp-1", name: "Ops", isGroup: true, memberIds: ["bot-1", "bot-2"] },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "unexpected" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const fixtureHome = mkdtempSync(join(tmpdir(), "gbot-doctor-probe-"));
  const env = cleanDoctorEnv(fixtureHome, {
    GROK_BOT_TEST: "1",
    GROK_BOT_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
    GROK_BOT_GATEWAY_TOKEN: "doctor-probe-secret",
  });

  const jsonRes = await execFileAsync(process.execPath, [CLI, "doctor", "--probe", "--json"], {
    encoding: "utf8",
    env,
    timeout: 20_000,
    windowsHide: true,
  });
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.probe.ok, true);
  assert.equal(payload.probe.connected, true);
  assert.equal(payload.probe.health.ok, true);
  assert.equal(payload.probe.health.status, 200);
  assert.equal(payload.probe.listAgents.ok, true);
  assert.equal(payload.probe.listAgents.bots, 2);
  assert.equal(payload.probe.listAgents.groups, 1);
  assert.deepEqual(payload.probe.listAgents.harnesses, { temporal: 1, box: 1 });
  assert.equal(jsonRes.stdout.includes("doctor-probe-secret"), false);

  const textRes = await execFileAsync(process.execPath, [CLI, "doctor", "--probe"], {
    encoding: "utf8",
    env,
    timeout: 20_000,
    windowsHide: true,
  });
  assert.match(textRes.stdout, /live probe: ok/);
  assert.match(textRes.stdout, /health: ok \(200,/);
  assert.match(textRes.stdout, /listAgents: ok \(.*, 2 bots, 1 groups; harnesses: temporal=1, box=1\)/);
  assert.equal(seen.some((req) => req.includes("sendPrompt")), false);
});
