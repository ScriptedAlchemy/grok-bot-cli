import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

import { GATEWAY_MAX_RESPONSE_BYTES, getTranscriptTail, sendPrompt } from "../src/core/gateway.js";

const session = { gatewayUrl: "http://127.0.0.1:1340", gatewayToken: "t" };
const roster = { agents: [{ id: "bot-1", name: "General" }] };

function mockGateway(t, send) {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    return send();
  });
}

test("test mode: a loopback gateway is served, a live gateway host is refused before any request", async (t) => {
  const received = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    received.push({ url: req.url, body: JSON.parse(text) });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url === "/api/listAgents" ? roster : { messageId: "m-loop" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const local = { gatewayUrl: "http://127.0.0.1:" + server.address().port, gatewayToken: "t" };

  const out = await sendPrompt(local, "General", "hi");
  assert.deepEqual(out, {
    target: { id: "bot-1", name: "General", title: "", description: "", avatarShape: "", avatarColor: "", isGroup: false, memberIds: [] },
    result: { messageId: "m-loop" },
    delivery: "accepted",
    messageId: "m-loop",
  });
  assert.deepEqual(received.map((r) => r.url), ["/api/listAgents", "/api/sendPrompt"]);
  assert.equal(received[1].body.prompt, "hi");

  // A non-routable host, and the production escape hatch switched on: production
  // policy would let this through, test mode must still refuse it.
  process.env.GROK_BOT_ALLOW_ANY_GATEWAY = "1";
  t.after(() => { delete process.env.GROK_BOT_ALLOW_ANY_GATEWAY; });
  await assert.rejects(
    sendPrompt({ gatewayUrl: "https://gateway.invalid", gatewayToken: "t" }, "General", "hi"),
    { message: 'Rejected gateway URL host "gateway.invalid": test mode (GROK_BOT_TEST / NODE_ENV=test) only allows http(s) loopback gateways.' },
  );
  assert.equal(received.length, 2, "the refused send reached no server");
});

test("sendPrompt accepts only a confirmed messageId receipt", async (t) => {
  mockGateway(t, () => new Response(JSON.stringify({ messageId: "m-1" }), { status: 200 }));
  const out = await sendPrompt(session, "General", "hi");
  assert.equal(out.delivery, "accepted");
  assert.equal(out.messageId, "m-1");
});

test("sendPrompt without a receipt is unknown, not accepted", async (t) => {
  mockGateway(t, () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const out = await sendPrompt(session, "General", "hi");
  assert.equal(out.delivery, "unknown");
  assert.equal(out.messageId, undefined);
});

function mockAckGateway(t, transcript) {
  let nonce;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      nonce = JSON.parse(init.body).clientNonce;
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) return transcript(nonce);
    return new Response("{}", { status: 404 });
  });
}

test("sendPrompt confirms an { accepted: true } ack by finding its clientNonce in the transcript", async (t) => {
  mockAckGateway(t, (nonce) => new Response(JSON.stringify({
    entries: [{ id: "t7u", role: "user", clientNonce: "someone-else" }, { id: "t8u", role: "user", clientNonce: nonce }],
  }), { status: 200 }));
  const out = await sendPrompt(session, "General", "hi");
  assert.equal(out.delivery, "accepted");
  assert.equal(out.messageId, "t8u");
});

test("sendPrompt keeps an { accepted: true } ack unknown when its clientNonce is not in the transcript", async (t) => {
  mockAckGateway(t, () => new Response(JSON.stringify({ entries: [{ id: "t7u", role: "user", clientNonce: "someone-else" }] }), { status: 200 }));
  const out = await sendPrompt(session, "General", "hi");
  assert.equal(out.delivery, "unknown");
  assert.equal(out.messageId, undefined);
});

test("sendPrompt keeps an { accepted: true } ack unknown when the transcript read fails", async (t) => {
  mockAckGateway(t, () => new Response("boom", { status: 500 }));
  const out = await sendPrompt(session, "General", "hi");
  assert.equal(out.delivery, "unknown");
  assert.equal(out.messageId, undefined);
});

test("sendPrompt rejects on a 4xx and preserves the target id", async (t) => {
  mockGateway(t, () => new Response(JSON.stringify({ message: "nope" }), { status: 400 }));
  await assert.rejects(sendPrompt(session, "General", "hi"), (e) => {
    assert.equal(e.delivery, "rejected");
    assert.equal(e.targetId, "bot-1");
    return true;
  });
});

test("sendPrompt rejects a cancelled preflight without fetching", async (t) => {
  const controller = new AbortController();
  controller.abort();
  let received = 0;
  t.mock.method(globalThis, "fetch", async () => {
    received++;
    throw new Error("Unexpected request after cancellation");
  });
  await assert.rejects(sendPrompt(session, "General", "hi", { signal: controller.signal }), (error) => {
    assert.equal(error.delivery, "rejected");
    assert.equal(error.reason, "cancelled");
    return true;
  });
  assert.equal(received, 0);
});

test("sendPrompt preserves a resolution error before prompt transmission", async (t) => {
  const failure = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const original = Object.getOwnPropertyDescriptors(failure);
  const received = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    received.push(new URL(url).pathname);
    throw failure;
  });
  await assert.rejects(sendPrompt(session, "General", "hi"), (error) => {
    assert.equal(error, failure);
    return true;
  });
  assert.deepEqual(received, ["/api/listAgents"]);
  assert.deepEqual(Object.getOwnPropertyDescriptors(failure), original);
});

test("sendPrompt marks transport loss unknown with a no-retry hint", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    throw new TypeError("fetch failed");
  });
  await assert.rejects(sendPrompt(session, "General", "hi"), (e) => {
    assert.equal(e.delivery, "unknown");
    assert.match(e.message, /delivery unknown; check the thread before resending/);
    return true;
  });
});

test("sendPrompt preserves an unknown timeout without mutating its DOMException", async (t) => {
  const failure = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const original = Object.getOwnPropertyDescriptors(failure);
  const received = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    received.push(new URL(url).pathname);
    if (String(url).endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    throw failure;
  });

  await assert.rejects(sendPrompt(session, "General", "hi"), (error) => {
    assert.equal(error.delivery, "unknown");
    assert.equal(error.targetId, "bot-1");
    assert.equal(error.name, "TimeoutError");
    assert.equal(error.cause, failure);
    assert.match(error.message, /delivery unknown; check the thread before resending/);
    return true;
  });
  assert.deepEqual(received, ["/api/listAgents", "/api/sendPrompt"]);
  assert.equal(failure.message, "The operation was aborted due to timeout");
  assert.deepEqual(Object.getOwnPropertyDescriptors(failure), original);
});

test("oversized gateway responses abort mid-stream instead of buffering", async (t) => {
  mockGateway(t, () => new Response("x".repeat(GATEWAY_MAX_RESPONSE_BYTES + 8), { status: 200 }));
  await assert.rejects(sendPrompt(session, "General", "hi"), /too large/);
});

test("getTranscriptTail clamps the limit to 1-200 like the CLI and tool", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    seen.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ entries: [] }), { status: 200 });
  });
  await getTranscriptTail(session, "General", 99999);
  assert.equal(seen[0].limit, 200);
  await getTranscriptTail(session, "General", -3);
  assert.equal(seen[1].limit, 1);
});

const temporalRoster = { agents: [{ id: "bot-1", name: "General", harness: "temporal" }] };

function withCursorAccessToken(t, token = "cursor-access") {
  const previous = process.env.CURSOR_ACCESS_TOKEN;
  const previousBase = process.env.CURSOR_API_BASE_URL;
  process.env.CURSOR_ACCESS_TOKEN = token;
  // Test mode only allows loopback backends; point EnsureSandBox/SendGrokBotUserMessage there.
  process.env.CURSOR_API_BASE_URL = "http://127.0.0.1:1340";
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_ACCESS_TOKEN;
    else process.env.CURSOR_ACCESS_TOKEN = previous;
    if (previousBase === undefined) delete process.env.CURSOR_API_BASE_URL;
    else process.env.CURSOR_API_BASE_URL = previousBase;
  });
}

test("temporal harness bots send via SendGrokBotUserMessage, not box sendPrompt", async (t) => {
  withCursorAccessToken(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : null });
    if (path.endsWith("/api/listAgents")) return new Response(JSON.stringify(temporalRoster), { status: 200 });
    if (path.endsWith("/SendGrokBotUserMessage")) {
      return new Response(JSON.stringify({
        dispatched: true,
        delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL",
        mode: "GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE",
      }), { status: 200 });
    }
    if (path.endsWith("/api/getAgentTranscriptTail")) {
      return new Response(JSON.stringify({ entries: [{ id: "t9u", clientNonce: calls.at(-2).body.messageId }] }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  });
  const out = await sendPrompt(session, "General", "hi from temporal");
  assert.equal(out.delivery, "accepted");
  assert.equal(out.messageId, "t9u");
  assert.deepEqual(calls.map((c) => c.path), [
    "/api/listAgents",
    "/aiserver.v1.GrokBotService/SendGrokBotUserMessage",
    "/api/getAgentTranscriptTail",
  ]);
  assert.equal(calls[1].body.text, "hi from temporal");
  assert.equal(calls[1].body.agentId, "bot-1");
  assert.equal(typeof calls[1].body.messageId, "string");
});

test("server-hosted 409 from box sendPrompt falls back to SendGrokBotUserMessage once", async (t) => {
  withCursorAccessToken(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : null });
    if (path.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (path.endsWith("/api/sendPrompt")) {
      return new Response(JSON.stringify({ message: "This Bot runs on the server, and this version of the app can't message it. Update the app and try again." }), { status: 409 });
    }
    if (path.endsWith("/SendGrokBotUserMessage")) {
      return new Response(JSON.stringify({
        dispatched: true,
        delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL",
      }), { status: 200 });
    }
    if (path.endsWith("/api/getAgentTranscriptTail")) return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    return new Response("unexpected", { status: 500 });
  });
  const out = await sendPrompt(session, "General", "recover");
  assert.equal(out.delivery, "accepted");
  assert.ok(out.messageId);
  assert.deepEqual(calls.map((c) => c.path), [
    "/api/listAgents",
    "/api/sendPrompt",
    "/aiserver.v1.GrokBotService/SendGrokBotUserMessage",
    "/api/getAgentTranscriptTail",
  ]);
});

test("non-server 409 from box sendPrompt does not fall back to a second delivery", async (t) => {
  withCursorAccessToken(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (path.endsWith("/api/sendPrompt")) {
      return new Response(JSON.stringify({ message: "Bot is busy" }), { status: 409 });
    }
    return new Response("unexpected", { status: 500 });
  });
  await assert.rejects(sendPrompt(session, "General", "busy"), (e) => {
    assert.equal(e.delivery, "rejected");
    assert.equal(e.targetId, "bot-1");
    assert.match(e.message, /Bot is busy/);
    return true;
  });
  assert.deepEqual(calls, ["/api/listAgents", "/api/sendPrompt"]);
});

test("temporal harness with only GROK_BOT_GATEWAY_* override rejects without guessing CURSOR_ACCESS_TOKEN", async (t) => {
  const previousUrl = process.env.GROK_BOT_GATEWAY_URL;
  const previousToken = process.env.GROK_BOT_GATEWAY_TOKEN;
  const previousAccess = process.env.CURSOR_ACCESS_TOKEN;
  process.env.GROK_BOT_GATEWAY_URL = "http://127.0.0.1:1340";
  process.env.GROK_BOT_GATEWAY_TOKEN = "override-token";
  process.env.CURSOR_ACCESS_TOKEN = "unrelated-account-token";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.GROK_BOT_GATEWAY_URL;
    else process.env.GROK_BOT_GATEWAY_URL = previousUrl;
    if (previousToken === undefined) delete process.env.GROK_BOT_GATEWAY_TOKEN;
    else process.env.GROK_BOT_GATEWAY_TOKEN = previousToken;
    if (previousAccess === undefined) delete process.env.CURSOR_ACCESS_TOKEN;
    else process.env.CURSOR_ACCESS_TOKEN = previousAccess;
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(new URL(url).pathname);
    if (String(url).endsWith("/api/listAgents")) return new Response(JSON.stringify(temporalRoster), { status: 200 });
    throw new Error("unexpected request " + url);
  });
  await assert.rejects(sendPrompt(session, "General", "no bound creds"), (e) => {
    assert.equal(e.delivery, "rejected");
    assert.equal(e.targetId, "bot-1");
    assert.match(e.message, /GROK_BOT_GATEWAY_URL\/TOKEN alone is not enough|without Cursor account credentials/);
    return true;
  });
  assert.deepEqual(calls, ["/api/listAgents"]);
});
