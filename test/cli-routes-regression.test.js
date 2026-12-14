import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/bin/gbot.mjs", import.meta.url));

async function createRegressionFixture(t, { boxHandler, backendHandler } = {}) {
  const home = mkdtempSync(join(tmpdir(), "gbot-cli-regression-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const boxServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ plane: "box", url: req.url, body });
    const [status, payload] = boxHandler(req.url, body, calls);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  const backendServer = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ plane: "backend", url: req.url, body });
    const [status, payload] = backendHandler
      ? backendHandler(req.url, body, calls)
      : [404, { error: "unexpected backend call" }];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  boxServer.listen(0, "127.0.0.1");
  backendServer.listen(0, "127.0.0.1");
  await Promise.all([once(boxServer, "listening"), once(backendServer, "listening")]);
  t.after(() => Promise.all([
    new Promise((resolve) => boxServer.close(resolve)),
    new Promise((resolve) => backendServer.close(resolve)),
  ]));

  const baseEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(baseEnv)) {
    if (/^(GROK_BOT_|CURSOR_|SAND_)/.test(key)) delete baseEnv[key];
  }
  const boxUrl = `http://127.0.0.1:${boxServer.address().port}`;
  const env = {
    ...baseEnv,
    GROK_BOT_TEST: "1",
    GROK_BOT_ALLOW_LOCAL_GATEWAY: "1",
    GROK_BOT_GATEWAY_URL: boxUrl,
    GROK_BOT_GATEWAY_TOKEN: "fixture-box-token",
    CURSOR_API_BASE_URL: `http://127.0.0.1:${backendServer.address().port}`,
  };
  const run = (args, extraEnv = {}) => {
    const merged = { ...env, ...extraEnv };
    for (const [k, v] of Object.entries(merged)) {
      if (v === null || v === undefined) delete merged[k];
    }
    return exec(process.execPath, [CLI, ...args], { env: merged });
  };
  return { calls, home, run, boxUrl };
}

test("CLI bots/* and groups/* full CRUD routes work end-to-end against gateway", async (t) => {
  const agents = [
    { id: "bot-1", name: "Alpha", title: "Lead", description: "first", isGroup: false, harness: "box" },
    { id: "bot-2", name: "Beta", title: "Sub", description: "second", isGroup: false, harness: "temporal" },
  ];
  const f = await createRegressionFixture(t, {
    boxHandler: (url, body) => {
      if (url === "/api/listAgents") return [200, { agents }];
      if (url === "/api/createAgent") {
        const created = { id: "bot-3", ...body, isGroup: false };
        agents.push(created);
        return [200, { agent: created }];
      }
      if (url === "/api/updateAgent") {
        const rec = agents.find((a) => a.id === body.id);
        Object.assign(rec, body.profile);
        return [200, { agent: rec }];
      }
      if (url === "/api/setAgentNotifyOnUpdates") {
        const rec = agents.find((a) => a.id === body.id);
        rec.notifyOnAgentUpdates = body.isEnabled;
        return [200, {}];
      }
      if (url === "/api/setAgentHiddenFromSidebar") {
        const rec = agents.find((a) => a.id === body.id);
        rec.hiddenFromSidebar = body.isHidden;
        return [200, {}];
      }
      if (url === "/api/deleteAgent") {
        const idx = agents.findIndex((a) => a.id === body.id);
        if (idx >= 0) agents.splice(idx, 1);
        return [200, {}];
      }
      if (url === "/api/createGroup") {
        const grp = { id: "grp-1", name: body.name, description: body.description, isGroup: true, memberIds: body.memberAgentIds };
        agents.push(grp);
        return [200, { agent: grp }];
      }
      if (url === "/api/setGroupMembers") {
        const grp = agents.find((a) => a.id === body.id);
        grp.memberIds = body.memberAgentIds;
        return [200, { agent: grp }];
      }
      return [404, { error: `unexpected ${url}` }];
    },
  });

  // bots create / list / get / update / delete
  const createdBot = JSON.parse((await f.run(["bots", "create", "--name", "Gamma", "--title", "Helper", "--json"])).stdout);
  assert.equal(createdBot.id, "bot-3");
  assert.equal(createdBot.name, "Gamma");

  const botsList = JSON.parse((await f.run(["bots", "list", "--json"])).stdout);
  assert.equal(botsList.length, 3);

  const botGot = JSON.parse((await f.run(["bots", "get", "Gamma", "--json"])).stdout);
  assert.equal(botGot.id, "bot-3");

  const botUpdated = JSON.parse((await f.run(["bots", "update", "Gamma", "--description", "updated", "--notify", "off", "--hidden", "on", "--json"])).stdout);
  assert.equal(botUpdated.description, "updated");
  assert.equal(botUpdated.notifyOnAgentUpdates, false);
  assert.equal(botUpdated.hiddenFromSidebar, true);

  // groups create / list / get / members / add / remove / set / update / delete
  const createdGrp = JSON.parse((await f.run(["groups", "create", "--name", "Squad", "--member", "Alpha", "--json"])).stdout);
  assert.equal(createdGrp.id, "grp-1");
  assert.deepEqual(createdGrp.members, ["bot-1"]);

  const grpList = JSON.parse((await f.run(["groups", "list", "--json"])).stdout);
  assert.equal(grpList.length, 1);

  const grpGot = JSON.parse((await f.run(["groups", "get", "Squad", "--json"])).stdout);
  assert.equal(grpGot.id, "grp-1");

  const added = JSON.parse((await f.run(["groups", "add", "Squad", "Beta", "--json"])).stdout);
  assert.deepEqual(added.members, ["bot-1", "bot-2"]);

  const members = JSON.parse((await f.run(["groups", "members", "Squad", "--json"])).stdout);
  assert.equal(members.members.length, 2);

  const removed = JSON.parse((await f.run(["groups", "remove", "Squad", "Alpha", "--json"])).stdout);
  assert.deepEqual(removed.members, ["bot-2"]);

  const setOut = JSON.parse((await f.run(["groups", "set", "Squad", "--member", "Alpha", "--member", "Gamma", "--json"])).stdout);
  assert.deepEqual(setOut.members, ["bot-1", "bot-3"]);

  const updatedGrp = JSON.parse((await f.run(["groups", "update", "Squad", "--description", "core team", "--json"])).stdout);
  assert.equal(updatedGrp.description, "core team");

  const deletedGrp = JSON.parse((await f.run(["groups", "delete", "Squad", "--json"])).stdout);
  assert.equal(deletedGrp.id, "grp-1");

  const deletedBot = JSON.parse((await f.run(["bots", "delete", "Gamma", "--json"])).stdout);
  assert.equal(deletedBot.id, "bot-3");
});

test("CLI skills/* and approvals/* routes work end-to-end", async (t) => {
  const bot = { id: "bot-1", name: "Ops", isGroup: false };
  const workflows = [{ id: "wf-1", name: "Deploy", description: "Release checklist", source: "workflow" }];
  const entries = [
    {
      id: "card-1",
      kind: "send-message",
      message: {
        type: "auto-review-approval",
        approval: { requestId: "req-1", status: "pending", command: "npm test" },
      },
    },
  ];
  const f = await createRegressionFixture(t, {
    boxHandler: (url, body) => {
      if (url === "/api/listAgents") return [200, { agents: [bot] }];
      if (url === "/api/getAgentWorkflows") return [200, { workflows }];
      if (url === "/api/importAgentWorkflowText") {
        const added = { id: "wf-2", name: "Triage", description: "Issue triage", source: "workflow" };
        workflows.push(added);
        return [200, { workflows, result: { imported: [added] } }];
      }
      if (url === "/api/deleteAgentWorkflow") {
        const idx = workflows.findIndex((w) => w.id === body.workflowId);
        if (idx >= 0) workflows.splice(idx, 1);
        return [200, {}];
      }
      if (url === "/api/getAgentTranscriptTail") return [200, { entries }];
      if (url === "/api/resolveAutoReviewApproval") return [200, {}];
      return [404, { error: `unexpected ${url}` }];
    },
  });

  const skillFile = join(f.home, "triage.md");
  writeFileSync(skillFile, "---\nname: Triage\ndescription: Issue triage\n---\nCheck logs.\n", "utf8");

  const skillsInitial = JSON.parse((await f.run(["skills", "list", "--json"])).stdout);
  assert.equal(skillsInitial.length, 1);

  const skillAdded = JSON.parse((await f.run(["skills", "add", skillFile, "--json"])).stdout);
  assert.equal(skillAdded.id, "wf-2");

  const skillRemoved = JSON.parse((await f.run(["skills", "remove", "Triage", "--json"])).stdout);
  assert.equal(skillRemoved.id, "wf-2");

  const approvals = JSON.parse((await f.run(["approvals", "list", "Ops", "--json"])).stdout);
  assert.equal(approvals.approvals.length, 1);
  assert.equal(approvals.approvals[0].requestId, "req-1");

  const responded = JSON.parse((await f.run([
    "approvals", "respond", "--target", "Ops", "--entry-id", "card-1", "--request-id", "req-1", "--decision", "decline", "--json",
  ])).stdout);
  assert.equal(responded.delivery, "accepted");
  assert.equal(responded.decision, "decline");
});

test("CLI thread pagination (--before-seq, --since/--until), terminal sanitization, and export (markdown/json/jsonl/--out)", async (t) => {
  const bot = { id: "bot-1", name: "Hist\u001b[31mBot", isGroup: false };
  const pageLatest = {
    entries: [
      { id: "e3", role: "user", text: "third \u001b[2Jclear", timestampMs: 1700000003000 },
      { id: "e4", kind: "send-message", message: { type: "text", content: "fourth reply" }, timestampMs: 1700000004000 },
    ],
    nextBeforeSeq: 3,
  };
  const pageOlder = {
    entries: [
      { id: "e1", role: "user", text: "first prompt", timestampMs: 1700000001000 },
      { id: "e2", kind: "send-message", message: { type: "text", content: "second reply" }, timestampMs: 1700000002000 },
    ],
    nextBeforeSeq: 0,
  };
  const f = await createRegressionFixture(t, {
    boxHandler: (url, body) => {
      if (url === "/api/listAgents") return [200, { agents: [bot] }];
      if (url === "/api/getAgentTranscriptTail") {
        return [200, body.beforeSeq === 3 ? pageOlder : pageLatest];
      }
      if (url === "/api/getAgentTranscriptPage") {
        return [200, pageOlder];
      }
      return [404, { error: `unexpected ${url}` }];
    },
  });

  // Thread human output strips CSI escapes and prints nextBeforeSeq hint
  const humanThread = (await f.run(["thread", "bot-1"])).stdout;
  assert.equal(humanThread.includes("\u001b["), false);
  assert.match(humanThread, /HistBot/);
  assert.match(humanThread, /nextBeforeSeq: 3/);

  // Thread --before-seq & --since/--until
  const olderJson = JSON.parse((await f.run(["thread", "bot-1", "--before-seq", "3", "--json"])).stdout);
  assert.equal(olderJson.entryCount, 2);
  assert.equal(olderJson.nextBeforeSeq, undefined);
  assert.equal(olderJson.transcript.entries[0].id, "e1");

  const rangeJson = JSON.parse((await f.run([
    "thread", "bot-1", "--since", "2023-11-14T22:13:20Z", "--until", "2023-11-14T22:13:25Z", "--json",
  ])).stdout);
  assert.equal(rangeJson.entryCount, 2);
  const pageCall = f.calls.find((c) => c.url === "/api/getAgentTranscriptPage");
  assert.ok(pageCall);
  assert.equal(typeof pageCall.body.sinceMs, "number");
  assert.equal(typeof pageCall.body.untilMs, "number");

  // Export markdown across both pages (chronological order e1 -> e4)
  const mdFile = join(f.home, "transcript.md");
  const mdExport = JSON.parse((await f.run(["export", "bot-1", "--format", "markdown", "--out", mdFile, "--json"])).stdout);
  assert.equal(mdExport.exitCode, 0);
  assert.equal(mdExport.pages, 2);
  assert.equal(mdExport.entryCount, 4);
  assert.deepEqual(mdExport.entries.map((e) => e.id), ["e1", "e2", "e3", "e4"]);
  const fileText = readFileSync(mdFile, "utf8");
  assert.match(fileText, /# HistBot \(bot: bot-1\)/);
  assert.match(fileText, /first prompt/);
  assert.equal(fileText.includes("\u001b["), false);

  // Export jsonl
  const jsonlExport = JSON.parse((await f.run(["export", "bot-1", "--format", "jsonl", "--json"])).stdout);
  assert.equal(jsonlExport.content.split("\n").length, 4);
});

test("CLI search routes box searchConversation and backend SearchGrokBotTranscripts", async (t) => {
  const boxBot = { id: "bot-box", name: "LocalBot", harness: "box" };
  const tempBot = { id: "bot-srv", name: "CloudBot", harness: "temporal" };
  const f = await createRegressionFixture(t, {
    boxHandler: (url, body) => {
      if (url === "/api/listAgents") return [200, { agents: [boxBot, tempBot] }];
      if (url === "/api/searchConversation") {
        return [200, {
          matches: [{ entryId: "m-box-1", role: "assistant", snippet: `box hit for ${body.query}`, timestampMs: 1700000001000 }],
          nextBeforeSeq: 12,
        }];
      }
      return [404, { error: `unexpected ${url}` }];
    },
    backendHandler: (url, body) => {
      if (url === "/aiserver.v1.GrokBotService/EnsureSandBox") {
        return [200, { gatewayUrl: f.boxUrl, gatewayToken: "fixture-box-token" }];
      }
      if (url === "/aiserver.v1.GrokBotService/SearchGrokBotTranscripts") {
        return [200, {
          messageMatches: [
            { agentId: body.agentId || "bot-srv", entryId: "m-srv-1", seq: "44", role: "user", timestampMs: "1700000005000", snippet: `cloud hit for ${body.query}` },
          ],
          complete: false,
          continuation: "cont-token-2",
        }];
      }
      return [404, { error: `unexpected ${url}` }];
    },
  });

  // Box targeted search
  const boxDoc = JSON.parse((await f.run(["search", "deploy", "LocalBot", "--json"])).stdout);
  assert.equal(boxDoc.exitCode, 0);
  assert.equal(boxDoc.route, "box");
  assert.equal(boxDoc.count, 1);
  assert.equal(boxDoc.nextBeforeSeq, 12);
  assert.equal(boxDoc.matches[0].entryId, "m-box-1");

  // Temporal targeted search via backend SearchGrokBotTranscripts
  const srvDoc = JSON.parse((await f.run(["search", "incident", "CloudBot", "--json"], {
    GROK_BOT_GATEWAY_URL: null,
    GROK_BOT_GATEWAY_TOKEN: null,
    CURSOR_ACCESS_TOKEN: "tok-search",
  })).stdout);
  assert.equal(srvDoc.exitCode, 0);
  assert.equal(srvDoc.route, "server");
  assert.equal(srvDoc.coverage, "resumable");
  assert.equal(srvDoc.continuation, "cont-token-2");
  assert.equal(srvDoc.matches[0].entryId, "m-srv-1");
  const srvCall = f.calls.find((c) => c.url === "/aiserver.v1.GrokBotService/SearchGrokBotTranscripts");
  assert.deepEqual(srvCall.body, { target: 1, query: "incident", limit: 20, agentId: "bot-srv" });

  // Global cross-conversation search via backend SearchGrokBotTranscripts
  const globalDoc = JSON.parse((await f.run(["search", "quarterly", "--continuation", "cont-token-2", "--json"], {
    GROK_BOT_GATEWAY_URL: null,
    GROK_BOT_GATEWAY_TOKEN: null,
    CURSOR_ACCESS_TOKEN: "tok-search",
  })).stdout);
  assert.equal(globalDoc.exitCode, 0);
  assert.equal(globalDoc.route, "server");
  assert.equal(globalDoc.target, undefined);
  const globalCall = f.calls.filter((c) => c.url === "/aiserver.v1.GrokBotService/SearchGrokBotTranscripts").at(-1);
  assert.equal(globalCall.body.continuation, "cont-token-2");
  assert.equal(globalCall.body.agentId, undefined);
});
