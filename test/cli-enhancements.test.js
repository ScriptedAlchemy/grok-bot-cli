import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/bin/gbot.mjs", import.meta.url));
const bot = { id: "bot-1", name: "Researcher", title: "Lab" };
const group = { id: "grp-1", name: "Launch", isGroup: true, memberIds: ["bot-1"] };

async function createCliFixture(t, handler) {
  const home = mkdtempSync(join(tmpdir(), "gbot-cli-enhancements-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ url: req.url, body });
    const [status, payload, headers = {}] = handler(req.url, body, calls);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const baseEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(baseEnv)) {
    if (/^(GROK_BOT_|CURSOR_|SAND_)/.test(key)) delete baseEnv[key];
  }
  const boxUrl = `http://127.0.0.1:${server.address().port}`;
  const env = {
    ...baseEnv,
    GROK_BOT_TEST: "1",
    GROK_BOT_ALLOW_LOCAL_GATEWAY: "1",
    GROK_BOT_GATEWAY_URL: boxUrl,
    GROK_BOT_GATEWAY_TOKEN: "fixture-token",
  };
  const run = (args, extraEnv = {}) => {
    const merged = { ...env, ...extraEnv };
    for (const [k, v] of Object.entries(merged)) {
      if (v === null || v === undefined) delete merged[k];
    }
    return exec(process.execPath, [CLI, ...args], { env: merged });
  };
  return { calls, run, home, baseEnv, boxUrl };
}

test("thread --json exposes consistent cursor, entryCount, and gapReset on initial and rooted reads", async (t) => {
  const entries = [
    { id: "e1", role: "user", content: "hello" },
    { id: "e2", kind: "send-message", message: { type: "text", content: "world" } },
  ];
  const f = await createCliFixture(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot, group] }];
    if (url === "/api/getAgentTranscriptTail") return [200, { entries }];
    if (url === "/api/getAgentThread") return [200, { entries }];
    return [404, { error: "unexpected" }];
  });

  const initial = JSON.parse((await f.run(["thread", "Researcher", "--json"])).stdout);
  assert.equal(initial.cursor, "e2");
  assert.equal(initial.entryCount, 2);
  assert.equal(initial.gapReset, false);
  assert.deepEqual(initial.transcript.entries, entries);

  const delta = JSON.parse((await f.run(["thread", "Researcher", "--after", initial.cursor, "--json"])).stdout);
  assert.equal(delta.cursor, "e2");
  assert.equal(delta.entryCount, 0);
  assert.equal(delta.gapReset, false);
  assert.deepEqual(delta.transcript.entries, []);

  const rooted = JSON.parse((await f.run(["thread", "Researcher", "--root", "e1", "--json"])).stdout);
  assert.equal(rooted.cursor, "e2");
  assert.equal(rooted.entryCount, 2);
  assert.deepEqual(rooted.thread.entries, entries);
});

test("send --verify confirms delivery in thread after an unconfirmed 200 or 502 without resending", async (t) => {
  let lastNonce;
  const f = await createCliFixture(t, (url, body) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/sendPrompt") {
      lastNonce = body.clientNonce;
      return [200, { ok: true }];
    }
    if (url === "/api/getAgentTranscriptTail") {
      return [200, { entries: [{ id: "confirmed-9", role: "user", clientNonce: lastNonce }] }];
    }
    return [404, { error: "unexpected" }];
  });

  const res = await f.run(["send", "Researcher", "hello", "--verify", "--json"]);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.delivery, "accepted");
  assert.equal(payload.messageId, "confirmed-9");
  assert.deepEqual(payload.verification, {
    status: "delivered",
    checked: true,
    method: "clientNonce",
    messageId: "confirmed-9",
    attempts: 1,
  });
  assert.equal(f.calls.filter((c) => c.url === "/api/sendPrompt").length, 1);

  const textRes = await f.run(["send", "Researcher", "hello again", "--verify"]);
  assert.match(textRes.stdout, /message confirmed-9 \(verified in thread\)/);
});

test("send --json reports classified gateway errors (404, 401, 409 server-bot) with reason, status, and actionable hint", async (t) => {
  const f404 = await createCliFixture(t, () => [404, { message: "route gone" }]);
  const err404 = await f404.run(["send", "Researcher", "ping", "--json"]).catch((e) => e);
  assert.equal(err404.code, 1);
  const doc404 = JSON.parse(err404.stdout);
  assert.equal(doc404.exitCode, 1);
  assert.equal(doc404.delivery, "rejected");
  assert.equal(doc404.status, 404);
  assert.equal(doc404.reason, "gateway-not-found");
  assert.match(doc404.hint, /stale cached gateway route|box slept/i);

  const f401 = await createCliFixture(t, () => [401, { message: "invalid token" }]);
  const err401 = await f401.run(["send", "Researcher", "ping", "--json"]).catch((e) => e);
  assert.equal(err401.code, 1);
  const doc401 = JSON.parse(err401.stdout);
  assert.equal(doc401.exitCode, 1);
  assert.equal(doc401.status, 401);
  assert.equal(doc401.reason, "auth-failed");
  assert.match(doc401.hint, /credentials were rejected|gbot doctor/i);

  const f409 = await createCliFixture(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/sendPrompt") {
      return [409, { message: "This Bot runs on the server, and this version of the app can't message it. Update the app and try again." }];
    }
    return [404, { error: "unexpected" }];
  });
  const err409 = await f409.run(["send", "Researcher", "ping", "--verify", "--json"]).catch((e) => e);
  assert.equal(err409.code, 1);
  const doc409 = JSON.parse(err409.stdout);
  assert.equal(doc409.exitCode, 1);
  assert.equal(doc409.delivery, "rejected");
  assert.equal(doc409.status, 409);
  assert.equal(doc409.reason, "server-bot-unsupported");
  assert.match(doc409.hint, /runs on the server.*not delivered.*Update the Grok Bot desktop app/i);
  assert.equal(f409.calls.filter((c) => c.url === "/api/sendPrompt").length, 1);
  assert.equal(f409.calls.filter((c) => c.url === "/api/getAgentTranscriptTail").length, 0);
});

test("send prints explicit delivery unknown warning in human output when receipt is unconfirmed", async (t) => {
  const f = await createCliFixture(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/sendPrompt") return [200, { ok: true }];
    return [404, { error: "unexpected" }];
  });

  const res = await f.run(["send", "Researcher", "ping"]);
  assert.match(res.stdout, /^Sent to bot Researcher \(bot-1\); delivery unknown \(check the thread before resending\);/);
});

test("send --json transparently falls back from box 409 to backend SendGrokBotUserMessage and verifies via GetGrokBotSendStatus", async (t) => {
  let seenNonce;
  const f = await createCliFixture(t, (url, body) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/sendPrompt") {
      seenNonce = body.clientNonce;
      return [409, { message: "This Bot runs on the server, and this version of the app can't message it." }];
    }
    if (url === "/api/getAgentTranscriptTail") {
      return [200, { entries: [] }];
    }
    return [404, { error: "unexpected" }];
  });

  const backendServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    f.calls.push({ url: req.url, body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/aiserver.v1.GrokBotService/EnsureSandBox") {
      res.end(JSON.stringify({ gatewayUrl: f.boxUrl, gatewayToken: "fixture-token" }));
      return;
    }
    if (req.url === "/aiserver.v1.GrokBotService/SendGrokBotUserMessage") {
      res.end(JSON.stringify({ dispatched: true, delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL", workflowId: "wf-cli-1" }));
      return;
    }
    if (req.url === "/aiserver.v1.GrokBotService/GetGrokBotSendStatus") {
      res.end(JSON.stringify({ status: "GROK_BOT_SEND_STATUS_ACCEPTED", echoEntryId: "srv-echo-77" }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "unexpected" }));
  });
  backendServer.listen(0, "127.0.0.1");
  await once(backendServer, "listening");
  t.after(() => new Promise((resolve) => backendServer.close(resolve)));

  const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;
  const res = await f.run(["send", "Researcher", "hello temporal", "--json"], {
    GROK_BOT_GATEWAY_URL: null,
    GROK_BOT_GATEWAY_TOKEN: null,
    CURSOR_ACCESS_TOKEN: "cli-test-token",
    CURSOR_API_BASE_URL: backendUrl,
  });
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.exitCode, 0);
  assert.equal(doc.delivery, "accepted");
  assert.equal(doc.messageId, "srv-echo-77");
  assert.equal(doc.result.route, "server");
  assert.equal(doc.result.delivery, "ACCEPTED_TEMPORAL");
  assert.equal(doc.result.workflowId, "wf-cli-1");
  assert.equal(doc.verification.method, "sendStatus");
  const serverReq = f.calls.find((c) => c.url === "/aiserver.v1.GrokBotService/SendGrokBotUserMessage");
  assert.equal(serverReq.body.messageId, seenNonce);
  assert.equal(doc.clientNonce, seenNonce);
});

test("send forwards --reply-to and --client-nonce on both box and temporal paths and echoes clientNonce", async (t) => {
  const temporalBot = { id: "bot-srv", name: "TemporalBot", harness: "temporal" };
  const f = await createCliFixture(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot, temporalBot] }];
    if (url === "/api/sendPrompt") return [200, { messageId: "box-reply-1" }];
    return [404, { error: "unexpected" }];
  });

  const backendServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    f.calls.push({ url: req.url, body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/aiserver.v1.GrokBotService/EnsureSandBox") {
      res.end(JSON.stringify({ gatewayUrl: f.boxUrl, gatewayToken: "fixture-token" }));
      return;
    }
    if (req.url === "/aiserver.v1.GrokBotService/SendGrokBotUserMessage") {
      res.end(JSON.stringify({ dispatched: true, delivery: "ACCEPTED_TEMPORAL" }));
      return;
    }
    if (req.url === "/aiserver.v1.GrokBotService/GetGrokBotSendStatus") {
      res.end(JSON.stringify({ status: "ACCEPTED", echoEntryId: "srv-reply-1" }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "unexpected" }));
  });
  backendServer.listen(0, "127.0.0.1");
  await once(backendServer, "listening");
  t.after(() => new Promise((resolve) => backendServer.close(resolve)));
  const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;

  const boxRes = await f.run([
    "send", "Researcher", "box reply", "--correlation-id", "corr-box-1", "--reply-to", "msg-root-box", "--client-nonce", "nonce-cli-box", "--json",
  ]);
  const boxDoc = JSON.parse(boxRes.stdout);
  assert.equal(boxDoc.exitCode, 0);
  assert.equal(boxDoc.clientNonce, "nonce-cli-box");
  assert.equal(boxDoc.replyTo, "msg-root-box");
  const boxReq = f.calls.find((c) => c.url === "/api/sendPrompt");
  assert.equal(boxReq.body.replyToId, "msg-root-box");
  assert.equal(boxReq.body.clientNonce, "nonce-cli-box");

  const srvRes = await f.run(
    ["send", "TemporalBot", "temporal reply", "--correlation-id", "corr-srv-1", "--reply-to", "msg-root-srv", "--client-nonce", "nonce-cli-srv", "--json"],
    {
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      CURSOR_ACCESS_TOKEN: "cli-test-token",
      CURSOR_API_BASE_URL: backendUrl,
    },
  );
  const srvDoc = JSON.parse(srvRes.stdout);
  assert.equal(srvDoc.exitCode, 0);
  assert.equal(srvDoc.delivery, "accepted");
  assert.equal(srvDoc.messageId, "srv-reply-1");
  assert.equal(srvDoc.clientNonce, "nonce-cli-srv");
  assert.equal(srvDoc.replyTo, "msg-root-srv");
  const srvReq = f.calls.find((c) => c.url === "/aiserver.v1.GrokBotService/SendGrokBotUserMessage");
  assert.equal(srvReq.body.replyToId, "msg-root-srv");
  assert.equal(srvReq.body.messageId, "nonce-cli-srv");
  assert.equal(f.calls.filter((c) => c.url === "/api/getAgentTranscriptTail").length, 0);
});

test("send --json surfaces clientNonce and rejectionCode when temporal GetGrokBotSendStatus returns REJECTED", async (t) => {
  const temporalBot = { id: "bot-srv", name: "TemporalBot", harness: "temporal" };
  const f = await createCliFixture(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [temporalBot] }];
    return [404, { error: "unexpected" }];
  });

  const backendServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    f.calls.push({ url: req.url, body: raw ? JSON.parse(raw) : {} });
    res.setHeader("content-type", "application/json");
    if (req.url === "/aiserver.v1.GrokBotService/EnsureSandBox") {
      res.end(JSON.stringify({ gatewayUrl: f.boxUrl, gatewayToken: "fixture-token" }));
      return;
    }
    if (req.url === "/aiserver.v1.GrokBotService/SendGrokBotUserMessage") {
      res.end(JSON.stringify({ dispatched: true, delivery: "ACCEPTED_TEMPORAL" }));
      return;
    }
    if (req.url === "/aiserver.v1.GrokBotService/GetGrokBotSendStatus") {
      res.end(JSON.stringify({ status: "GROK_BOT_SEND_STATUS_REJECTED", rejectionCode: "send/rate-limited" }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "unexpected" }));
  });
  backendServer.listen(0, "127.0.0.1");
  await once(backendServer, "listening");
  t.after(() => new Promise((resolve) => backendServer.close(resolve)));

  const err = await f.run(
    ["send", "TemporalBot", "will reject", "--client-nonce", "nonce-reject-cli", "--json"],
    {
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      CURSOR_ACCESS_TOKEN: "cli-test-token",
      CURSOR_API_BASE_URL: `http://127.0.0.1:${backendServer.address().port}`,
    },
  ).catch((e) => e);
  assert.equal(err.code, 1);
  const doc = JSON.parse(err.stdout);
  assert.equal(doc.exitCode, 1);
  assert.equal(doc.delivery, "rejected");
  assert.equal(doc.reason, "server-send-rejected");
  assert.equal(doc.code, "send/rate-limited");
  assert.equal(doc.clientNonce, "nonce-reject-cli");
  assert.equal(doc.verification.status, "rejected");
});

test("send, thread, and skills report missing gateway auth instead of falling back to --files directory errors", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "gbot-no-auth-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData/Roaming") };
  for (const key of Object.keys(env)) {
    if (/^(GROK_BOT_|CURSOR_|SAND_)/.test(key)) delete env[key];
  }
  env.GROK_BOT_TEST = "1";

  const sendErr = await exec(process.execPath, [CLI, "send", "Researcher", "hi", "--json"], { env }).catch((e) => e);
  assert.equal(sendErr.code, 1);
  const sendDoc = JSON.parse(sendErr.stdout);
  assert.equal(sendDoc.code, "MISSING_DESCRIPTOR");
  assert.equal(sendDoc.reason, "descriptor-missing");
  assert.match(sendDoc.error, /No Grok Bot gateway session or credentials found/);
  assert.equal(/agents directory|macOS app/i.test(sendDoc.error), false);

  for (const args of [["thread", "Researcher"], ["skills", "list"]]) {
    const err = await exec(process.execPath, [CLI, ...args], { env }).catch((e) => e);
    assert.notEqual(err.code, 0);
    const combined = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
    assert.match(combined, /No Grok Bot gateway session or credentials found/);
    assert.equal(/Could not find a Grok Bot agents directory/i.test(combined), false);
  }
});

test("bots list and bots get expose harness field in JSON and human output", async (t) => {
  const agents = [
    { id: "bot-1", name: "Researcher", title: "Lab", harness: "temporal" },
    { id: "bot-2", name: "Builder", harness: "box" },
    group,
  ];
  const f = await createCliFixture(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents }];
    return [404, { error: "unexpected" }];
  });

  const listJson = JSON.parse((await f.run(["bots", "list", "--json"])).stdout);
  assert.equal(listJson.length, 2);
  assert.equal(listJson[0].harness, "temporal");
  assert.equal(listJson[1].harness, "box");

  const listText = (await f.run(["bots", "list"])).stdout;
  assert.match(listText, /harness temporal/);
  assert.match(listText, /harness box/);

  const getJson = JSON.parse((await f.run(["bots", "get", "Researcher", "--json"])).stdout);
  assert.equal(getJson.harness, "temporal");
});
