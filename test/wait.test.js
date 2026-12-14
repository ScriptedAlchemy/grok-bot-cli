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

import { waitForReply } from "../src/core/gateway.js";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/bin/gbot.mjs", import.meta.url));
const bot = { id: "bot-1", name: "Researcher", title: "Lab" };

async function withFakeGateway(t, handler) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ url: req.url, body });
    const [status, payload] = handler(req.url, body, calls);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    url,
    session: { gatewayUrl: url, gatewayToken: "test-token" },
  };
}

test("waitForReply captures baseline and returns when a new bot reply arrives", async (t) => {
  let tailCalls = 0;
  const f = await withFakeGateway(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/getAgentTranscriptTail") {
      tailCalls += 1;
      if (tailCalls === 1) {
        return [200, { entries: [{ id: "e1", role: "user", text: "old" }] }];
      }
      if (tailCalls === 2) {
        return [200, { entries: [{ id: "e1", role: "user", text: "old" }, { id: "e2", kind: "tool-call" }] }];
      }
      return [200, {
        entries: [
          { id: "e1", role: "user", text: "old" },
          { id: "e2", kind: "tool-call" },
          { id: "e3", kind: "send-message", message: { type: "text", content: "fresh answer" } },
        ],
      }];
    }
    return [404, { error: "unexpected" }];
  });

  const out = await waitForReply(f.session, "Researcher", { timeoutMs: 2000, intervalMs: 50 });
  assert.equal(out.status, "replied");
  assert.equal(out.polls, 3);
  assert.equal(out.cursor, "e3");
  assert.equal(out.reply.id, "e3");
  assert.equal(f.calls.filter((c) => c.url === "/api/listAgents").length, 1);
  assert.equal(f.calls.filter((c) => c.url === "/api/sendPrompt").length, 0);
});

test("waitForReply matches by clientNonce and correlates requestId", async (t) => {
  let tailCalls = 0;
  const f = await withFakeGateway(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/getAgentTranscriptTail") {
      tailCalls += 1;
      if (tailCalls === 1) {
        return [200, { entries: [{ id: "u0", role: "user", text: "earlier" }] }];
      }
      return [200, {
        entries: [
          { id: "u0", role: "user", text: "earlier" },
          { id: "u1", role: "user", clientNonce: "nonce-42", requestId: "req-42", text: "ask" },
          { id: "a-other", kind: "send-message", requestId: "req-other", message: { type: "text", content: "unrelated" } },
          { id: "a-match", kind: "send-message", requestId: "req-42", message: { type: "text", content: "exact match" } },
        ],
      }];
    }
    return [404, { error: "unexpected" }];
  });

  const out = await waitForReply(f.session, "Researcher", { clientNonce: "nonce-42", timeoutMs: 2000, intervalMs: 50 });
  assert.equal(out.status, "replied");
  assert.equal(out.reply.id, "a-match");
  assert.equal(out.entries.length, 1);
});

test("waitForReply returns needs-approval when a pending approval card arrives", async (t) => {
  const f = await withFakeGateway(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/getAgentTranscriptTail") {
      return [200, {
        entries: [
          { id: "u1", role: "user", text: "run command" },
          {
            id: "card-1",
            kind: "send-message",
            message: {
              type: "auto-review-approval",
              approval: { requestId: "req-approve-1", status: "pending", command: "ls -la" },
            },
          },
        ],
      }];
    }
    return [404, { error: "unexpected" }];
  });

  const out = await waitForReply(f.session, "Researcher", { after: "u1", timeoutMs: 2000, intervalMs: 50 });
  assert.equal(out.status, "needs-approval");
  assert.equal(out.approval.entryId, "card-1");
  assert.equal(out.approval.requestId, "req-approve-1");
});

test("waitForReply returns gap-reset when after cursor is absent and retries transient 502", async (t) => {
  let tailCalls = 0;
  const f = await withFakeGateway(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/getAgentTranscriptTail") {
      tailCalls += 1;
      if (tailCalls === 1) return [502, { error: "temporary upstream" }];
      return [200, { entries: [{ id: "e99", role: "assistant", text: "hello" }] }];
    }
    return [404, { error: "unexpected" }];
  });

  const gap = await waitForReply(f.session, "Researcher", { after: "missing-id", timeoutMs: 2000, intervalMs: 50 });
  assert.equal(gap.status, "gap-reset");
  assert.equal(gap.cursor, "e99");
  assert.equal(gap.polls, 2);
});

test("waitForReply fails fast on 401 and respects AbortSignal", async (t) => {
  const f = await withFakeGateway(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/getAgentTranscriptTail") return [401, { error: "unauthorized" }];
    return [404, { error: "unexpected" }];
  });

  await assert.rejects(
    () => waitForReply(f.session, "Researcher", { after: "u1", timeoutMs: 2000, intervalMs: 50 }),
    /401/,
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => waitForReply(f.session, "Researcher", { timeoutMs: 2000, signal: ac.signal }),
    /cancelled/i,
  );
});

test("CLI gbot wait --json emits consistent results for replied, timeout, and missing auth", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "gbot-wait-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const baseEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData/Roaming") };
  for (const key of Object.keys(baseEnv)) {
    if (/^(GROK_BOT_|CURSOR_|SAND_)/.test(key)) delete baseEnv[key];
  }

  let polls = 0;
  const f = await withFakeGateway(t, (url) => {
    if (url === "/api/listAgents") return [200, { agents: [bot] }];
    if (url === "/api/getAgentTranscriptTail") {
      polls += 1;
      if (polls === 1) {
        return [200, { entries: [{ id: "u1", role: "user", clientNonce: "cli-nonce-1", text: "hi" }] }];
      }
      return [200, {
        entries: [
          { id: "u1", role: "user", clientNonce: "cli-nonce-1", text: "hi" },
          { id: "a1", kind: "send-message", message: { type: "text", content: "cli reply ok" } },
        ],
      }];
    }
    return [404, { error: "unexpected" }];
  });

  const gwEnv = {
    ...baseEnv,
    GROK_BOT_TEST: "1",
    GROK_BOT_ALLOW_LOCAL_GATEWAY: "1",
    GROK_BOT_GATEWAY_URL: f.url,
    GROK_BOT_GATEWAY_TOKEN: "fixture-token",
  };

  const okRes = await exec(
    process.execPath,
    [CLI, "wait", "Researcher", "--client-nonce", "cli-nonce-1", "--timeout-ms", "2000", "--interval-ms", "50", "--json"],
    { env: gwEnv },
  );
  const okDoc = JSON.parse(okRes.stdout);
  assert.equal(okDoc.status, "replied");
  assert.equal(okDoc.exitCode, 0);
  assert.equal(okDoc.target.id, "bot-1");
  assert.equal(okDoc.reply.id, "a1");
  assert.equal(okDoc.reply.text, "cli reply ok");

  const timeoutErr = await exec(
    process.execPath,
    [CLI, "wait", "Researcher", "--after", "a1", "--timeout-ms", "120", "--interval-ms", "50", "--json"],
    { env: gwEnv },
  ).catch((e) => e);
  assert.equal(timeoutErr.code, 1);
  const timeoutDoc = JSON.parse(timeoutErr.stdout);
  assert.equal(timeoutDoc.status, "timeout");
  assert.equal(timeoutDoc.exitCode, 1);
  assert.equal(timeoutDoc.cursor, "a1");

  const noAuthErr = await exec(
    process.execPath,
    [CLI, "wait", "Researcher", "--json"],
    { env: { ...baseEnv, GROK_BOT_TEST: "1" } },
  ).catch((e) => e);
  assert.equal(noAuthErr.code, 1);
  const noAuthDoc = JSON.parse(noAuthErr.stdout);
  assert.equal(noAuthDoc.exitCode, 1);
  assert.equal(noAuthDoc.code, "MISSING_DESCRIPTOR");
});
