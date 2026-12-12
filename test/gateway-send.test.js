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

test("sendPrompt polls transcript with bounded retries on { accepted: true } without resending sendPrompt", async (t) => {
  let sendCalls = 0;
  let tailCalls = 0;
  let nonce;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      sendCalls += 1;
      nonce = JSON.parse(init.body).clientNonce;
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      const entries = tailCalls < 2
        ? [{ id: "old", role: "user", clientNonce: "other" }]
        : [{ id: "old", role: "user", clientNonce: "other" }, { id: "t-delayed", role: "user", metadata: { clientNonce: nonce } }];
      return new Response(JSON.stringify({ entries }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  const out = await sendPrompt(session, "General", "hi", { verifyDelaysMs: [1, 1] });
  assert.equal(sendCalls, 1, "sendPrompt must never be retried");
  assert.equal(tailCalls, 2);
  assert.equal(out.delivery, "accepted");
  assert.equal(out.messageId, "t-delayed");
  assert.deepEqual(out.verification, {
    status: "delivered",
    checked: true,
    method: "clientNonce",
    messageId: "t-delayed",
    attempts: 2,
  });
});

test("sendPrompt with verify:true confirms an unconfirmed 200 or recovers from a 502 if clientNonce landed, never resending", async (t) => {
  let sendCalls = 0;
  let nonce;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      sendCalls += 1;
      nonce = JSON.parse(init.body).clientNonce;
      return new Response(JSON.stringify({ message: "Bad Gateway" }), { status: 502 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      return new Response(JSON.stringify({ entries: [{ id: "m-recovered", clientNonce: nonce }] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  const recovered = await sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [1] });
  assert.equal(sendCalls, 1, "sendPrompt must never be retried");
  assert.equal(recovered.delivery, "accepted");
  assert.equal(recovered.messageId, "m-recovered");
  assert.deepEqual(recovered.verification, {
    status: "delivered",
    checked: true,
    method: "clientNonce",
    messageId: "m-recovered",
    attempts: 1,
    recoveredFromError: true,
  });
});

test("sendPrompt with verify:true preserves unknown failure and verification metadata when 502 message never landed", async (t) => {
  let sendCalls = 0;
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      sendCalls += 1;
      return new Response(JSON.stringify({ message: "Bad Gateway" }), { status: 502 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [{ id: "unrelated", clientNonce: "other" }] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await assert.rejects(
    sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [1] }),
    (error) => {
      assert.equal(error.delivery, "unknown");
      assert.equal(error.status, 502);
      assert.equal(error.reason, "gateway-unavailable");
      assert.deepEqual(error.verification, {
        status: "unknown",
        checked: true,
        attempts: 2,
        reason: "nonce-not-found",
      });
      return true;
    },
  );
  assert.equal(sendCalls, 1, "sendPrompt must never be retried");
  assert.equal(tailCalls, 2);
});

test("sendPrompt with verify:true does not poll transcript when gateway explicitly rejects with 400", async (t) => {
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) return new Response(JSON.stringify({ message: "bad request" }), { status: 400 });
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await assert.rejects(
    sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [1] }),
    (error) => {
      assert.equal(error.delivery, "rejected");
      assert.equal(error.status, 400);
      assert.equal(error.verification, undefined);
      return true;
    },
  );
  assert.equal(tailCalls, 0);
});

test("sendPrompt classifies HTTP 409 server-bot rejection as rejected without resending or polling transcript", async (t) => {
  let sendCalls = 0;
  let tailCalls = 0;
  const serverBotMessage = "This Bot runs on the server, and this version of the app can't message it. Update the app and try again.";
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      sendCalls += 1;
      return new Response(JSON.stringify({ message: serverBotMessage }), { status: 409 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await assert.rejects(
    sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [1] }),
    (error) => {
      assert.equal(error.name, "GatewayError");
      assert.equal(error.delivery, "rejected");
      assert.equal(error.status, 409);
      assert.equal(error.reason, "server-bot-unsupported");
      assert.equal(error.targetId, "bot-1");
      assert.equal(error.verification, undefined);
      assert.match(error.hint, /runs on the server.*not delivered.*Update the Grok Bot desktop app/i);
      assert.match(error.message, /sendPrompt failed: 409/);
      return true;
    },
  );
  assert.equal(sendCalls, 1, "409 server-bot rejection must never resend");
  assert.equal(tailCalls, 0, "409 rejection is definitive and must not poll transcript");
});
