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

import {
  interruptAgentRun,
  listAgents,
  listServerAgents,
  respondGrokApproval,
  rollBackConversation,
  startFreshConversation,
  updateAgent,
} from "../src/core/gateway.js";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/bin/gbot.mjs", import.meta.url));

async function withDualServers(t, boxHandler, backendHandler) {
  const calls = [];
  const boxServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ plane: "box", url: req.url, body });
    const [status, payload, headers = {}] = boxHandler(req.url, body, calls);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(payload));
  });
  const backendServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ plane: "backend", url: req.url, body, auth: req.headers.authorization });
    const [status, payload, headers = {}] = backendHandler(req.url, body, calls);
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(payload));
  });
  boxServer.listen(0, "127.0.0.1");
  backendServer.listen(0, "127.0.0.1");
  await Promise.all([once(boxServer, "listening"), once(backendServer, "listening")]);
  t.after(() => Promise.all([
    new Promise((resolve) => boxServer.close(resolve)),
    new Promise((resolve) => backendServer.close(resolve)),
  ]));

  const boxUrl = `http://127.0.0.1:${boxServer.address().port}`;
  const backendUrl = `http://127.0.0.1:${backendServer.address().port}`;
  const saved = {
    GROK_BOT_TEST: process.env.GROK_BOT_TEST,
    CURSOR_API_BASE_URL: process.env.CURSOR_API_BASE_URL,
    CURSOR_ACCESS_TOKEN: process.env.CURSOR_ACCESS_TOKEN,
  };
  process.env.GROK_BOT_TEST = "1";
  process.env.CURSOR_API_BASE_URL = backendUrl;
  process.env.CURSOR_ACCESS_TOKEN = "backend-test-token";
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return {
    calls,
    boxUrl,
    backendUrl,
    session: { gatewayUrl: boxUrl, gatewayToken: "box-test-token" },
  };
}

test("respondGrokApproval routes temporal auto-review and local-tool approvals to backend GrokBotService", async (t) => {
  const temporalBot = { id: "bot-t1", name: "Temporal", harness: "temporal" };
  const entries = [
    {
      id: "e-auto",
      kind: "send-message",
      message: {
        type: "auto-review-approval",
        approval: { requestId: "req-auto-1", status: "pending", command: "git status" },
      },
    },
    {
      id: "e-local",
      kind: "send-message",
      message: {
        type: "local-tool-permission",
        ask: { requestId: "req-local-1", status: "pending", action: "run-command", target: "npm test", machineId: "m1" },
      },
    },
  ];
  const f = await withDualServers(
    t,
    (url) => {
      if (url === "/api/listAgents") return [200, { agents: [temporalBot] }];
      if (url === "/api/getAgentTranscriptTail") return [200, { entries }];
      return [500, { error: "box should not be called for temporal approvals" }];
    },
    (url) => {
      if (url === "/aiserver.v1.GrokBotService/ResolveGrokBotAutoReviewApproval") {
        return [200, { dispatched: true, workflowId: "wf-auto" }];
      }
      if (url === "/aiserver.v1.GrokBotService/ResolveGrokBotLocalToolPermission") {
        return [200, { dispatched: true, workflowId: "wf-local" }];
      }
      return [404, { error: "unexpected" }];
    },
  );

  const autoOut = await respondGrokApproval(f.session, "Temporal", {
    entryId: "e-auto",
    requestId: "req-auto-1",
    decision: "accept",
  });
  assert.equal(autoOut.route, "server");
  assert.equal(autoOut.delivery, "accepted");
  const autoCall = f.calls.find((c) => c.url === "/aiserver.v1.GrokBotService/ResolveGrokBotAutoReviewApproval");
  assert.deepEqual(autoCall.body, {
    agentId: "bot-t1",
    requestId: "req-auto-1",
    resolution: 1,
    approvalPlatform: "desktop",
  });

  const localOut = await respondGrokApproval(f.session, "Temporal", {
    entryId: "e-local",
    requestId: "req-local-1",
    decision: "decline",
  });
  assert.equal(localOut.route, "server");
  const localCall = f.calls.find((c) => c.url === "/aiserver.v1.GrokBotService/ResolveGrokBotLocalToolPermission");
  assert.deepEqual(localCall.body, {
    agentId: "bot-t1",
    entryId: "e-local",
    requestId: "req-local-1",
    resolution: 2,
  });
  assert.equal(f.calls.filter((c) => c.plane === "box" && c.url.includes("resolve")).length, 0);
});

test("respondGrokApproval surfaces backend refusal on ResolveGrokBotLocalToolPermission", async (t) => {
  const temporalBot = { id: "bot-t1", name: "Temporal", harness: "temporal" };
  const entries = [
    {
      id: "e-local",
      kind: "send-message",
      message: {
        type: "local-tool-permission",
        ask: { requestId: "req-local-2", status: "pending", action: "run-command", target: "ls", machineId: "m1" },
      },
    },
  ];
  const f = await withDualServers(
    t,
    (url) => {
      if (url === "/api/listAgents") return [200, { agents: [temporalBot] }];
      if (url === "/api/getAgentTranscriptTail") return [200, { entries }];
      return [404, { error: "unexpected" }];
    },
    (url) => {
      if (url === "/aiserver.v1.GrokBotService/ResolveGrokBotLocalToolPermission") {
        return [200, { refusal: { failureCode: "approval/expired", message: "request expired" } }];
      }
      return [404, { error: "unexpected" }];
    },
  );

  await assert.rejects(
    () => respondGrokApproval(f.session, "Temporal", { entryId: "e-local", requestId: "req-local-2", decision: "accept" }),
    (err) => err.code === "approval/expired" && err.delivery === "rejected",
  );
});

test("updateAgent routes temporal notify/hidden settings to SetGrokBotAgentClientState without touching box updateAgent", async (t) => {
  const temporalBot = { id: "bot-t1", name: "Temporal", harness: "temporal" };
  const f = await withDualServers(
    t,
    (url) => {
      if (url === "/api/listAgents") return [200, { agents: [temporalBot] }];
      return [500, { error: "box write should not be invoked for temporal client state" }];
    },
    (url) => {
      if (url === "/aiserver.v1.GrokBotService/SetGrokBotAgentClientState") {
        return [200, { state: { updatedAtMs: "1700000000000" } }];
      }
      return [404, { error: "unexpected" }];
    },
  );

  const updated = await updateAgent(f.session, "Temporal", {
    notifyOnAgentUpdates: false,
    hiddenFromSidebar: true,
  });
  assert.equal(updated.notifyOnAgentUpdates, false);
  assert.equal(updated.hiddenFromSidebar, true);
  const stateCall = f.calls.find((c) => c.url === "/aiserver.v1.GrokBotService/SetGrokBotAgentClientState");
  assert.deepEqual(stateCall.body, {
    agentId: "bot-t1",
    notifyOnUpdatesEnabled: false,
    hiddenFromSidebar: true,
  });
  assert.equal(f.calls.filter((c) => c.url === "/api/updateAgent").length, 0);
});

test("listServerAgents and listAgents fallbackToBackend recover roster via ListGrokBotAgents when box is hibernated", async (t) => {
  const f = await withDualServers(
    t,
    () => [417, {}, {
      "x-anyrun-error-source": "anyrun-proxy",
      "x-anyrun-failure-reason": "pod_hibernated",
    }],
    (url) => {
      if (url === "/aiserver.v1.GrokBotService/ListGrokBotAgents") {
        return [200, {
          agents: [
            { id: "srv-uuid-1", agentId: "bot-t1", name: "CloudBot", harness: "temporal", kind: 1 },
            { id: "srv-uuid-2", agentId: "room-1", name: "TeamRoom", harness: "temporal", kind: "GROK_BOT_AGENT_KIND_ROOM", memberAgentIds: ["bot-t1"] },
          ],
        }];
      }
      return [404, { error: "unexpected" }];
    },
  );

  const direct = await listServerAgents(f.session);
  assert.equal(direct.length, 2);
  assert.equal(direct[0].id, "bot-t1");
  assert.equal(direct[0].isGroup, false);
  assert.equal(direct[0].harness, "temporal");
  assert.equal(direct[1].id, "room-1");
  assert.equal(direct[1].isGroup, true);
  assert.deepEqual(direct[1].memberIds, ["bot-t1"]);

  // Default listAgents preserves 417 error contract; opt-in fallbackToBackend uses ListGrokBotAgents.
  await assert.rejects(() => listAgents(f.session), { status: 417 });
  const recovered = await listAgents(f.session, { fallbackToBackend: true });
  assert.equal(recovered.length, 2);
  assert.equal(recovered[0].id, "bot-t1");
});

test("session controls interrupt, fresh, rollback route by harness and fall back from box 409 to backend", async (t) => {
  const boxBot = { id: "bot-b1", name: "BoxBot", harness: "box" };
  const tempBot = { id: "bot-t1", name: "TempBot", harness: "temporal" };
  const mysteryBot = { id: "bot-m1", name: "MysteryBot" };
  const f = await withDualServers(
    t,
    (url, body) => {
      if (url === "/api/listAgents") return [200, { agents: [boxBot, tempBot, mysteryBot] }];
      if (body.id === "bot-m1") {
        return [409, { message: "This Bot runs on the server, and this version of the app can't message it." }];
      }
      if (url === "/api/interruptAgentRun") return [200, { hadActiveRun: true }];
      if (url === "/api/startFreshConversation") return [200, null];
      if (url === "/api/rollBackConversation") return [200, null];
      return [404, { error: "unexpected" }];
    },
    (url) => {
      if (url === "/aiserver.v1.GrokBotService/InterruptGrokBotAgentRun") return [200, { hadActiveRun: false }];
      if (url === "/aiserver.v1.GrokBotService/StartFreshGrokBotConversation") return [200, {}];
      if (url === "/aiserver.v1.GrokBotService/RollBackGrokBotConversation") return [200, {}];
      return [404, { error: "unexpected" }];
    },
  );

  // Box bot -> box gateway
  const boxInt = await interruptAgentRun(f.session, "BoxBot", { sessionId: "sess-1" });
  assert.equal(boxInt.route, "box");
  assert.equal(boxInt.hadActiveRun, true);
  assert.deepEqual(f.calls.at(-1).body, { id: "bot-b1", sessionId: "sess-1" });

  // Temporal bot -> backend directly
  const srvInt = await interruptAgentRun(f.session, "TempBot", { sessionId: "sess-2" });
  assert.equal(srvInt.route, "server");
  assert.equal(srvInt.hadActiveRun, false);
  assert.equal(f.calls.at(-1).url, "/aiserver.v1.GrokBotService/InterruptGrokBotAgentRun");
  assert.deepEqual(f.calls.at(-1).body, { agentId: "bot-t1", reason: "user_interrupt", sessionId: "sess-2" });

  const srvFresh = await startFreshConversation(f.session, "TempBot");
  assert.equal(srvFresh.route, "server");
  assert.equal(f.calls.at(-1).url, "/aiserver.v1.GrokBotService/StartFreshGrokBotConversation");
  assert.deepEqual(f.calls.at(-1).body, { agentId: "bot-t1" });

  // Box 409 server-bot-unsupported -> backend fallback
  const fallbackRollback = await rollBackConversation(f.session, "MysteryBot");
  assert.equal(fallbackRollback.route, "server");
  assert.equal(f.calls.at(-1).url, "/aiserver.v1.GrokBotService/RollBackGrokBotConversation");
  assert.deepEqual(f.calls.at(-1).body, { agentId: "bot-m1" });
});

test("CLI interrupt, fresh, and rollback commands return consistent --json receipts", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "gbot-session-ctrl-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const temporalBot = { id: "bot-t1", name: "TempBot", harness: "temporal" };
  const f = await withDualServers(
    t,
    (url) => {
      if (url === "/api/listAgents") return [200, { agents: [temporalBot] }];
      return [404, { error: "unexpected" }];
    },
    (url) => {
      if (url === "/aiserver.v1.GrokBotService/EnsureSandBox") {
        return [200, { gatewayUrl: f.boxUrl, gatewayToken: "box-test-token" }];
      }
      if (url === "/aiserver.v1.GrokBotService/InterruptGrokBotAgentRun") return [200, { hadActiveRun: true }];
      if (url === "/aiserver.v1.GrokBotService/StartFreshGrokBotConversation") return [200, {}];
      if (url === "/aiserver.v1.GrokBotService/RollBackGrokBotConversation") return [200, {}];
      return [404, { error: "unexpected" }];
    },
  );
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GROK_BOT_TEST: "1",
    GROK_BOT_ALLOW_LOCAL_GATEWAY: "1",
    CURSOR_API_BASE_URL: f.backendUrl,
    CURSOR_ACCESS_TOKEN: "backend-test-token",
  };
  delete env.GROK_BOT_GATEWAY_URL;
  delete env.GROK_BOT_GATEWAY_TOKEN;

  const intDoc = JSON.parse((await exec(process.execPath, [CLI, "interrupt", "TempBot", "--session-id", "s-9", "--json"], { env })).stdout);
  assert.equal(intDoc.action, "interrupt");
  assert.equal(intDoc.exitCode, 0);
  assert.equal(intDoc.route, "server");
  assert.equal(intDoc.hadActiveRun, true);
  assert.equal(intDoc.sessionId, "s-9");

  const freshDoc = JSON.parse((await exec(process.execPath, [CLI, "fresh", "TempBot", "--json"], { env })).stdout);
  assert.equal(freshDoc.action, "fresh");
  assert.equal(freshDoc.exitCode, 0);
  assert.equal(freshDoc.route, "server");

  const rbDoc = JSON.parse((await exec(process.execPath, [CLI, "rollback", "TempBot", "--json"], { env })).stdout);
  assert.equal(rbDoc.action, "rollback");
  assert.equal(rbDoc.exitCode, 0);
  assert.equal(rbDoc.route, "server");
});
