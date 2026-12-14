import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  connectGateway,
  GATEWAY_MAX_RESPONSE_BYTES,
  getTranscriptTail,
  LIST_AGENTS_MAX_RESPONSE_BYTES,
  listAgents,
  sendPrompt,
} from "../src/core/gateway.js";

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
    clientNonce: received[1].body.clientNonce,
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

function encryptLinuxBasicText(value) {
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
  return Buffer.concat([Buffer.from("v10"), cipher.update(value, "utf8"), cipher.final()]).toString("base64");
}

async function withEnv(values, fn) {
  const prev = {};
  for (const key of Object.keys(values)) {
    prev[key] = process.env[key];
    if (values[key] == null) delete process.env[key];
    else process.env[key] = values[key];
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

test("sendPrompt routes HTTP 409 server-bot rejection to backend SendGrokBotUserMessage with same clientNonce", async (t) => {
  const calls = [];
  let boxNonce;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url: u, headers: init?.headers || {}, body });
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      boxNonce = body.clientNonce;
      return new Response(
        JSON.stringify({ message: "This Bot runs on the server, and this version of the app can't message it." }),
        { status: 409 },
      );
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      return new Response(
        JSON.stringify({
          dispatched: true,
          mode: "GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE",
          workflowId: "wf-1",
          delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL",
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      return new Response(
        JSON.stringify({ entries: [{ id: "srv-msg-1", role: "user", clientNonce: boxNonce }] }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      CURSOR_ACCESS_TOKEN: "test-cursor-token",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1349",
    },
    async () => {
      const out = await sendPrompt(session, "General", "hello server bot", { verifyDelaysMs: [1] });
      assert.equal(out.delivery, "accepted");
      assert.equal(out.messageId, "srv-msg-1");
      assert.equal(out.result.route, "server");
      assert.equal(out.result.delivery, "ACCEPTED_TEMPORAL");
      assert.equal(out.result.workflowId, "wf-1");
      assert.equal(out.verification.method, "clientNonce");
    },
  );

  const serverCall = calls.find((c) => c.url.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage"));
  assert.ok(serverCall, "expected SendGrokBotUserMessage backend call");
  assert.equal(serverCall.body.agentId, "bot-1");
  assert.equal(serverCall.body.messageId, boxNonce, "must reuse clientNonce as messageId");
  assert.equal(serverCall.body.text, "hello server bot");
  assert.equal(serverCall.body.source, 1);
  assert.equal(serverCall.body.initiator, 1);
  assert.equal(serverCall.body.sendSource, 1);
  assert.match(serverCall.body.sentAtMs, /^\d+$/);
  assert.equal(serverCall.headers.authorization, "Bearer test-cursor-token");
  assert.equal(serverCall.headers["connect-protocol-version"], "1");
  assert.equal(serverCall.headers["x-cursor-client-type"], "sand");
  assert.equal(serverCall.headers["x-cursor-client-source"], "sand-desktop");
});

test("sendPrompt routes temporal harness bots directly to SendGrokBotUserMessage using desktop sand-secrets.json and verifies via GetGrokBotSendStatus", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "gbot-linux-server-send-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configDir = join(home, ".config", "Grok Bot");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "desktop-status.json"),
    JSON.stringify({ appVersion: "1.11.1" }),
  );
  writeFileSync(
    join(configDir, "gateway-descriptor.json"),
    JSON.stringify({
      version: 4,
      entries: {
        acct1: {
          savedAtMs: Date.now(),
          encrypted: encryptLinuxBasicText(JSON.stringify({ baseUrl: "http://127.0.0.1:1340", token: "gw-token" })),
        },
      },
    }),
  );
  writeFileSync(
    join(configDir, "sand-secrets.json"),
    JSON.stringify({
      version: 1,
      "cursor-accounts": JSON.stringify({
        active: "acct1",
        accounts: {
          acct1: {
            "cursor-access-token": encryptLinuxBasicText("desktop-access-token"),
            "cursor-selected-team-id": encryptLinuxBasicText("99"),
          },
        },
      }),
    }),
  );

  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url: u, headers: init?.headers || {}, body });
    if (u.endsWith("/api/listAgents")) {
      return new Response(
        JSON.stringify({ agents: [{ id: "bot-temporal", name: "Grok Bot", harness: "temporal" }] }),
        { status: 200 },
      );
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      return new Response(
        JSON.stringify({ dispatched: true, delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL" }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      return new Response(
        JSON.stringify({ status: "GROK_BOT_SEND_STATUS_ACCEPTED", echoEntryId: "echo-42" }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      CURSOR_ACCESS_TOKEN: null,
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      CURSOR_API_BASE_URL: "http://127.0.0.1:1349",
    },
    async () => {
      const appSessionOptions = { platform: "linux", home, env: { XDG_CONFIG_HOME: join(home, ".config") } };
      const connected = await connectGateway({ appSessionOptions });
      const out = await sendPrompt(connected, "Grok Bot", "ping temporal", { verifyDelaysMs: [] });
      assert.equal(out.delivery, "accepted");
      assert.equal(out.messageId, "echo-42");
      assert.equal(out.result.route, "server");
      assert.equal(out.verification.method, "sendStatus");
      assert.equal(out.verification.messageId, "echo-42");
    },
  );

  assert.equal(calls.filter((c) => c.url.endsWith("/api/sendPrompt")).length, 0, "temporal bot skips box /api/sendPrompt");
  const sendCall = calls.find((c) => c.url.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage"));
  assert.equal(sendCall.headers.authorization, "Bearer desktop-access-token");
  assert.equal(sendCall.headers["x-cursor-team-id"], "99");
  assert.equal(sendCall.headers["x-cursor-client-version"], "1.11.1");
});

test("sendPrompt classifies SendGrokBotUserMessage REFUSED as rejected without retrying or polling", async (t) => {
  let serverCalls = 0;
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      return new Response(JSON.stringify({ message: "This Bot runs on the server, and this version of the app can't message it." }), { status: 409 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      serverCalls += 1;
      return new Response(
        JSON.stringify({
          delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED",
          refusal: { failureCode: "send/agent-unavailable", message: "Bot is paused" },
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      await assert.rejects(
        sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [1] }),
        (error) => {
          assert.equal(error.name, "GatewayError");
          assert.equal(error.delivery, "rejected");
          assert.equal(error.reason, "server-send-refused");
          assert.equal(error.code, "send/agent-unavailable");
          assert.match(error.message, /Bot is paused/);
          return true;
        },
      );
    },
  );
  assert.equal(serverCalls, 1);
  assert.equal(tailCalls, 0);
});

test("sendPrompt with verify:true recovers uncertain SendGrokBotUserMessage 502 via read-only GetGrokBotSendStatus without resending", async (t) => {
  let serverCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      return new Response(JSON.stringify({ message: "This Bot runs on the server, and this version of the app can't message it." }), { status: 409 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      serverCalls += 1;
      return new Response(JSON.stringify({ message: "Bad Gateway" }), { status: 502 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      return new Response(JSON.stringify({ status: 2, echoEntryId: "recovered-srv-9" }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      const out = await sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [] });
      assert.equal(out.delivery, "accepted");
      assert.equal(out.messageId, "recovered-srv-9");
      assert.equal(out.verification.method, "sendStatus");
      assert.equal(out.verification.recoveredFromError, true);
    },
  );
  assert.equal(serverCalls, 1, "SendGrokBotUserMessage must never be retried");
});

test("sendPrompt forwards replyToId and caller-supplied clientNonce on box and temporal paths", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    sent.push({ url: u, body });
    if (u.endsWith("/api/listAgents")) {
      return new Response(
        JSON.stringify({
          agents: [
            { id: "bot-box", name: "BoxBot", harness: "box" },
            { id: "bot-srv", name: "ServerBot", harness: "temporal" },
          ],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/sendPrompt")) {
      return new Response(JSON.stringify({ messageId: "box-m-1" }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      return new Response(
        JSON.stringify({ dispatched: true, delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL" }),
        { status: 200 },
      );
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      return new Response(
        JSON.stringify({ status: "GROK_BOT_SEND_STATUS_ACCEPTED", echoEntryId: "srv-m-1" }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      const boxOut = await sendPrompt(session, "BoxBot", "hello box", {
        replyToId: "parent-box-1",
        clientNonce: "caller-nonce-box",
      });
      assert.equal(boxOut.delivery, "accepted");
      assert.equal(boxOut.clientNonce, "caller-nonce-box");

      const srvOut = await sendPrompt(session, "ServerBot", "hello temporal", {
        replyToId: "parent-srv-1",
        clientNonce: "caller-nonce-srv",
        verifyDelaysMs: [],
      });
      assert.equal(srvOut.delivery, "accepted");
      assert.equal(srvOut.clientNonce, "caller-nonce-srv");
      assert.equal(srvOut.messageId, "srv-m-1");
    },
  );

  const boxCall = sent.find((c) => c.url.endsWith("/api/sendPrompt"));
  assert.equal(boxCall.body.replyToId, "parent-box-1");
  assert.equal(boxCall.body.clientNonce, "caller-nonce-box");

  const srvCall = sent.find((c) => c.url.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage"));
  assert.equal(srvCall.body.replyToId, "parent-srv-1");
  assert.equal(srvCall.body.messageId, "caller-nonce-srv");
  assert.equal(
    sent.filter((c) => c.url.endsWith("/api/getAgentTranscriptTail")).length,
    0,
    "temporal verification must check GetGrokBotSendStatus first without polling box transcript",
  );
});

test("temporal verifySendDelivery polls PENDING with bounded backoff until ACCEPTED without resending or calling box tail", async (t) => {
  let sendCalls = 0;
  let statusCalls = 0;
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) {
      return new Response(JSON.stringify({ agents: [{ id: "bot-t", name: "T", harness: "temporal" }] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      sendCalls += 1;
      return new Response(JSON.stringify({ dispatched: true, delivery: "ACCEPTED_TEMPORAL" }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      statusCalls += 1;
      if (statusCalls < 3) {
        return new Response(JSON.stringify({ status: "GROK_BOT_SEND_STATUS_PENDING" }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "GROK_BOT_SEND_STATUS_ACCEPTED", echoEntryId: "echo-after-pending" }), { status: 200 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      const out = await sendPrompt(session, "T", "wait pending", {
        clientNonce: "nonce-pending-ok",
        verifyDelaysMs: [1, 1],
      });
      assert.equal(out.delivery, "accepted");
      assert.equal(out.messageId, "echo-after-pending");
      assert.equal(out.clientNonce, "nonce-pending-ok");
      assert.deepEqual(out.verification, {
        status: "delivered",
        checked: true,
        method: "sendStatus",
        messageId: "echo-after-pending",
        attempts: 3,
      });
    },
  );
  assert.equal(sendCalls, 1, "must never auto-resend while polling PENDING");
  assert.equal(statusCalls, 3);
  assert.equal(tailCalls, 0);
});

test("temporal verifySendDelivery returns unknown (server-pending) when bounded PENDING retries are exhausted", async (t) => {
  let sendCalls = 0;
  let statusCalls = 0;
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) {
      return new Response(JSON.stringify({ agents: [{ id: "bot-t", name: "T", harness: "temporal" }] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      sendCalls += 1;
      return new Response(JSON.stringify({ dispatched: true, delivery: "ACCEPTED_TEMPORAL" }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      statusCalls += 1;
      return new Response(JSON.stringify({ status: 4 }), { status: 200 }); // PENDING
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      const out = await sendPrompt(session, "T", "still pending", {
        clientNonce: "nonce-pending-timeout",
        verifyDelaysMs: [1],
      });
      assert.equal(out.delivery, "unknown");
      assert.equal(out.messageId, undefined);
      assert.equal(out.clientNonce, "nonce-pending-timeout");
      assert.deepEqual(out.verification, {
        status: "unknown",
        checked: true,
        method: "sendStatus",
        attempts: 2,
        reason: "server-pending",
      });
    },
  );
  assert.equal(sendCalls, 1);
  assert.equal(statusCalls, 2);
  assert.equal(tailCalls, 0);
});

test("temporal verifySendDelivery fails explicitly when GetGrokBotSendStatus returns REJECTED", async (t) => {
  let sendCalls = 0;
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) {
      return new Response(JSON.stringify({ agents: [{ id: "bot-t", name: "T", harness: "temporal" }] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      sendCalls += 1;
      return new Response(JSON.stringify({ dispatched: true, delivery: "ACCEPTED_TEMPORAL" }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      return new Response(
        JSON.stringify({ status: "GROK_BOT_SEND_STATUS_REJECTED", rejectionCode: "send/quota-exceeded" }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      await assert.rejects(
        sendPrompt(session, "T", "rejected send", { clientNonce: "nonce-rejected", verifyDelaysMs: [1] }),
        (error) => {
          assert.equal(error.name, "GatewayError");
          assert.equal(error.delivery, "rejected");
          assert.equal(error.reason, "server-send-rejected");
          assert.equal(error.code, "send/quota-exceeded");
          assert.equal(error.clientNonce, "nonce-rejected");
          assert.equal(error.targetId, "bot-t");
          assert.deepEqual(error.verification, {
            status: "rejected",
            checked: true,
            method: "sendStatus",
            attempts: 1,
            reason: "server-rejected",
            rejectionCode: "send/quota-exceeded",
          });
          return true;
        },
      );
    },
  );
  assert.equal(sendCalls, 1);
  assert.equal(tailCalls, 0);
});

test("temporal verifySendDelivery falls back to box transcript tail when GetGrokBotSendStatus returns NOT_FOUND", async (t) => {
  const order = [];
  const tailLimits = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    if (u.endsWith("/api/listAgents")) {
      return new Response(JSON.stringify({ agents: [{ id: "bot-t", name: "T", harness: "temporal" }] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      order.push("send");
      return new Response(JSON.stringify({ dispatched: true, delivery: "ACCEPTED_TEMPORAL" }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
      order.push("status");
      return new Response(JSON.stringify({ status: "GROK_BOT_SEND_STATUS_NOT_FOUND" }), { status: 200 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      order.push("tail");
      tailLimits.push(body.limit);
      const entries = tailLimits.length < 2
        ? [{ id: "older", clientNonce: "other" }]
        : [{ id: "echo-tail-99", clientNonce: "nonce-not-found-fallback" }];
      return new Response(JSON.stringify({ entries }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: "test-token", CURSOR_API_BASE_URL: "http://127.0.0.1:1349" },
    async () => {
      const out = await sendPrompt(session, "T", "fallback test", {
        clientNonce: "nonce-not-found-fallback",
        verifyDelaysMs: [1],
      });
      assert.equal(out.delivery, "accepted");
      assert.equal(out.messageId, "echo-tail-99");
      assert.equal(out.verification.method, "clientNonce");
      assert.equal(out.verification.attempts, 3);
    },
  );
  assert.deepEqual(order, ["send", "status", "tail", "tail"]);
  assert.deepEqual(tailLimits, [50, 100]);
});

test("listAgents allows responses above 2 MiB up to 32 MiB while other gateway methods stay capped at 2 MiB", async (t) => {
  const bigDescription = "a".repeat(GATEWAY_MAX_RESPONSE_BYTES + 4096);
  const bigRoster = JSON.stringify({
    agents: [{ id: "bot-big", name: "AvatarBot", description: bigDescription }],
  });
  assert.ok(Buffer.byteLength(bigRoster, "utf8") > GATEWAY_MAX_RESPONSE_BYTES);
  assert.ok(Buffer.byteLength(bigRoster, "utf8") < LIST_AGENTS_MAX_RESPONSE_BYTES);

  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(bigRoster, { status: 200 });
    return new Response("y".repeat(GATEWAY_MAX_RESPONSE_BYTES + 16), { status: 200 });
  });

  const agents = await listAgents(session);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].id, "bot-big");

  await assert.rejects(getTranscriptTail(session, "AvatarBot", 10), /too large/);
});

test("listAgents rejects responses over 32 MiB", async (t) => {
  const chunk = new Uint8Array(1024 * 1024);
  const totalChunks = Math.ceil(LIST_AGENTS_MAX_RESPONSE_BYTES / chunk.byteLength) + 1;
  t.mock.method(globalThis, "fetch", async () => {
    let sent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent >= totalChunks) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    return new Response(stream, { status: 200 });
  });

  await assert.rejects(listAgents(session), /too large/);
});

test("GROK_BOT_GATEWAY_* override does not borrow CURSOR_ACCESS_TOKEN for temporal or fallback sends", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith("/api/listAgents")) {
      return new Response(
        JSON.stringify({
          agents: [
            { id: "bot-temp", name: "TempBot", harness: "temporal" },
            { id: "bot-plain", name: "PlainBot" },
          ],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/api/sendPrompt")) {
      return new Response(
        JSON.stringify({ message: "This Bot runs on the server, and this version of the app can't message it." }),
        { status: 409 },
      );
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      GROK_BOT_GATEWAY_URL: "http://127.0.0.1:1340",
      GROK_BOT_GATEWAY_TOKEN: "explicit-override-token",
      CURSOR_ACCESS_TOKEN: "ambient-cursor-token-must-not-be-borrowed",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1349",
    },
    async () => {
      const overrideSession = await connectGateway();

      await assert.rejects(
        sendPrompt(overrideSession, "TempBot", "hello"),
        (err) => {
          assert.equal(err.name, "GatewayError");
          assert.equal(err.delivery, "rejected");
          assert.equal(err.status, 409);
          assert.equal(err.reason, "server-bot-unsupported");
          return true;
        },
      );

      await assert.rejects(
        sendPrompt(overrideSession, "PlainBot", "hello"),
        (err) => {
          assert.equal(err.name, "GatewayError");
          assert.equal(err.delivery, "rejected");
          assert.equal(err.status, 409);
          assert.equal(err.reason, "server-bot-unsupported");
          return true;
        },
      );
    },
  );

  assert.equal(
    calls.filter((u) => u.includes("/SendGrokBotUserMessage")).length,
    0,
    "override session must never borrow CURSOR_ACCESS_TOKEN",
  );
});

for (const refusalText of [
  "A Sand box session is not permitted on this endpoint.",
  "Sandbox session may not make this request",
]) {
  test(`sendPrompt falls back to SendGrokBotUserMessage on 502 refusal (${refusalText}) with same clientNonce`, async (t) => {
    const calls = [];
    let boxNonce;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(init.body) : {};
      calls.push({ url: u, body });
      if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
      if (u.endsWith("/api/sendPrompt")) {
        boxNonce = body.clientNonce;
        return new Response(JSON.stringify({ message: refusalText }), { status: 502 });
      }
      if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
        return new Response(
          JSON.stringify({ dispatched: true, delivery: "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL" }),
          { status: 200 },
        );
      }
      if (u.endsWith("/aiserver.v1.GrokBotService/GetGrokBotSendStatus")) {
        return new Response(
          JSON.stringify({ status: "GROK_BOT_SEND_STATUS_ACCEPTED", echoEntryId: "echo-502-fallback" }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    });

    await withEnv(
      {
        GROK_BOT_TEST: "1",
        GROK_BOT_GATEWAY_URL: null,
        GROK_BOT_GATEWAY_TOKEN: null,
        CURSOR_ACCESS_TOKEN: "test-token",
        CURSOR_API_BASE_URL: "http://127.0.0.1:1349",
      },
      async () => {
        const out = await sendPrompt(session, "General", "fallback 502", { verifyDelaysMs: [] });
        assert.equal(out.delivery, "accepted");
        assert.equal(out.messageId, "echo-502-fallback");
        assert.equal(out.result.route, "server");
        assert.equal(out.clientNonce, boxNonce);
      },
    );

    const serverCall = calls.find((c) => c.url.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage"));
    assert.ok(serverCall);
    assert.equal(serverCall.body.messageId, boxNonce);
    assert.equal(calls.filter((c) => c.url.endsWith("/api/sendPrompt")).length, 1);
  });
}

test("sendPrompt classifies 502 sandbox refusal as rejected without backend creds and never polls or resends", async (t) => {
  let sendCalls = 0;
  let tailCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      sendCalls += 1;
      return new Response(JSON.stringify({ message: "A Sand box session is not permitted on this endpoint." }), { status: 502 });
    }
    if (u.endsWith("/api/getAgentTranscriptTail")) {
      tailCalls += 1;
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    { GROK_BOT_TEST: "1", CURSOR_ACCESS_TOKEN: null, GROK_BOT_GATEWAY_URL: null, GROK_BOT_GATEWAY_TOKEN: null },
    async () => {
      await assert.rejects(
        sendPrompt(session, "General", "hi", { verify: true, verifyDelaysMs: [1] }),
        (err) => {
          assert.equal(err.name, "GatewayError");
          assert.equal(err.status, 502);
          assert.equal(err.reason, "sand-send-refused");
          assert.equal(err.delivery, "rejected");
          assert.equal(err.verification, undefined);
          return true;
        },
      );
    },
  );
  assert.equal(sendCalls, 1);
  assert.equal(tailCalls, 0);
});

test("generic 502 Bad Gateway never falls back to SendGrokBotUserMessage even when CURSOR_ACCESS_TOKEN is set", async (t) => {
  let serverCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    if (u.endsWith("/api/sendPrompt")) {
      return new Response(JSON.stringify({ message: "Bad Gateway" }), { status: 502 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      serverCalls += 1;
      return new Response(JSON.stringify({ dispatched: true }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      CURSOR_ACCESS_TOKEN: "test-token",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1349",
    },
    async () => {
      await assert.rejects(
        sendPrompt(session, "General", "do not resend"),
        (err) => {
          assert.equal(err.status, 502);
          assert.equal(err.reason, "gateway-unavailable");
          assert.equal(err.delivery, "unknown");
          return true;
        },
      );
    },
  );
  assert.equal(serverCalls, 0, "generic 502 must never fall back or resend");
});

test("sendPrompt wraps fetch failed with cause, step name, and network-error classification while keeping delivery unknown", async (t) => {
  const rootCause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1340"), { code: "ECONNREFUSED" });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/listAgents")) return new Response(JSON.stringify(roster), { status: 200 });
    throw new TypeError("fetch failed", { cause: rootCause });
  });

  await assert.rejects(sendPrompt(session, "General", "hi"), (err) => {
    assert.equal(err.delivery, "unknown");
    assert.equal(err.reason, "network-error");
    assert.equal(err.method, "sendPrompt");
    assert.equal(err.code, "ECONNREFUSED");
    assert.match(err.causeSummary, /ECONNREFUSED/);
    assert.match(err.message, /sendPrompt \(127\.0\.0\.1:1340\) failed: fetch failed/);
    assert.match(err.message, /delivery unknown; check the thread before resending/);
    assert.equal(err.cause?.cause, rootCause);
    return true;
  });
});

test("backendCall wraps fetch failed on SendGrokBotUserMessage with step name, cause, and delivery unknown", async (t) => {
  const rootCause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/api/listAgents")) {
      return new Response(JSON.stringify({ agents: [{ id: "bot-t", name: "T", harness: "temporal" }] }), { status: 200 });
    }
    if (u.endsWith("/aiserver.v1.GrokBotService/SendGrokBotUserMessage")) {
      throw new TypeError("fetch failed", { cause: rootCause });
    }
    return new Response("{}", { status: 404 });
  });

  await withEnv(
    {
      GROK_BOT_TEST: "1",
      GROK_BOT_GATEWAY_URL: null,
      GROK_BOT_GATEWAY_TOKEN: null,
      CURSOR_ACCESS_TOKEN: "test-token",
      CURSOR_API_BASE_URL: "http://127.0.0.1:1349",
    },
    async () => {
      await assert.rejects(sendPrompt(session, "T", "hi"), (err) => {
        assert.equal(err.delivery, "unknown");
        assert.equal(err.reason, "network-error");
        assert.equal(err.method, "SendGrokBotUserMessage");
        assert.equal(err.code, "ECONNRESET");
        assert.match(err.causeSummary, /ECONNRESET/);
        assert.match(err.message, /SendGrokBotUserMessage \(127\.0\.0\.1:1349\) failed: fetch failed/);
        assert.equal(err.cause?.cause, rootCause);
        return true;
      });
    },
  );
});
