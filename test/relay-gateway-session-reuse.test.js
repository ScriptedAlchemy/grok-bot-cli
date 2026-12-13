import assert from "node:assert/strict";
import test from "node:test";

import { createRelayGateway } from "../src/core/relay/engine.js";

test("createRelayGateway reuses cached sessions across resolve/tail ticks and repeated sends while preserving refreshed routes", async () => {
  let connects = 0;
  const readSessions = [];
  const sendSessions = [];
  const gateway = createRelayGateway({
    descriptorMtimeMs: () => 1000,
    env: {},
    connect: async () => {
      connects += 1;
      return { gatewayUrl: `http://127.0.0.1:${1000 + connects}`, gatewayToken: `tok-${connects}` };
    },
    resolve: async (session, ref) => {
      readSessions.push(session);
      return { id: ref };
    },
    tail: async (session, id) => {
      readSessions.push(session);
      // Simulate gateway.js refreshGateway mutating the session in-place after hibernation.
      if (session.gatewayToken === "tok-1") {
        session.gatewayToken = "tok-refreshed-in-memory";
      }
      return { target: { id }, transcript: { entries: [] }, tokenSeen: session.gatewayToken };
    },
    send: async (session, id) => {
      sendSessions.push(session);
      return { target: { id }, delivery: "accepted", tokenSeen: session.gatewayToken };
    },
  });

  await gateway.resolve("bot-1");
  await gateway.tail("bot-1");
  const tail2 = await gateway.tail("bot-1");
  const sent1 = await gateway.send("bot-1", "hi", {});
  const sent2 = await gateway.send("bot-1", "hi again", {});

  assert.equal(connects, 2);
  assert.equal(readSessions.length, 3);
  assert.equal(readSessions[0], readSessions[1]);
  assert.equal(readSessions[1], readSessions[2]);
  assert.equal(tail2.tokenSeen, "tok-refreshed-in-memory");
  assert.equal(sendSessions.length, 2);
  assert.equal(sendSessions[0], sendSessions[1]);
  assert.equal(sent1.tokenSeen, sent2.tokenSeen);
});

test("createRelayGateway invalidates cached session when descriptor mtimeMs changes on disk", async () => {
  let connects = 0;
  let mtime = 100;
  const tokens = [];
  const gateway = createRelayGateway({
    descriptorMtimeMs: () => mtime,
    connect: async () => {
      connects += 1;
      return { gatewayToken: `tok-${connects}` };
    },
    tail: async (session) => {
      tokens.push(session.gatewayToken);
      return { entries: [] };
    },
  });

  await gateway.tail("bot-1");
  await gateway.tail("bot-1");
  mtime = 200;
  await gateway.tail("bot-1");
  await gateway.tail("bot-1");

  assert.equal(connects, 2);
  assert.deepEqual(tokens, ["tok-1", "tok-1", "tok-2", "tok-2"]);
});

test("createRelayGateway invalidates session on 401/403 for auth recovery but keeps session on transient 502", async () => {
  let connects = 0;
  let nextStatus = 200;
  const tokens = [];
  const gateway = createRelayGateway({
    descriptorMtimeMs: () => 500,
    connect: async () => {
      connects += 1;
      return { gatewayToken: `tok-${connects}` };
    },
    tail: async (session) => {
      tokens.push(session.gatewayToken);
      if (nextStatus !== 200) {
        const err = new Error(`status ${nextStatus}`);
        err.status = nextStatus;
        throw err;
      }
      return { entries: [] };
    },
  });

  await gateway.tail("bot-1");
  nextStatus = 502;
  await assert.rejects(() => gateway.tail("bot-1"), { status: 502 });
  nextStatus = 200;
  await gateway.tail("bot-1");
  assert.equal(connects, 1, "502 should not drop a valid session");

  for (const status of [401, 403]) {
    nextStatus = status;
    await assert.rejects(() => gateway.tail("bot-1"), { status });
    nextStatus = 200;
    await gateway.tail("bot-1");
  }
  assert.equal(connects, 3, "401 and 403 must invalidate cached session so next poll reconnects");
  assert.deepEqual(tokens, ["tok-1", "tok-1", "tok-1", "tok-1", "tok-2", "tok-2", "tok-3"]);
});
