import test from "node:test";
import assert from "node:assert/strict";
import {
  assertAllowedCredentialUrl,
  redactSecrets,
  resetPolicyWarnings,
} from "../src/core/url-policy.js";

// Unit tests run with GROK_BOT_TEST=1; production-policy
// cases opt out explicitly so the assertions below describe the real CLI.
function withEnv(values, fn) {
  values = { GROK_BOT_TEST: null, NODE_ENV: null, ...values };
  const prev = {};
  for (const key of Object.keys(values)) {
    prev[key] = process.env[key];
    const v = values[key];
    if (v == null) delete process.env[key];
    else process.env[key] = v;
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

test("allows https cursor.sh gateway hosts", () => {
  withEnv({ GROK_BOT_ALLOW_LOCAL_GATEWAY: null, GROK_BOT_ALLOW_ANY_GATEWAY: null }, () => {
    assert.equal(
      assertAllowedCredentialUrl("https://api2.cursor.sh"),
      "https://api2.cursor.sh",
    );
    assert.equal(
      assertAllowedCredentialUrl("https://box-abc.cursor.sh/"),
      "https://box-abc.cursor.sh",
    );
    assert.equal(
      assertAllowedCredentialUrl("https://agent.cursor.com"),
      "https://agent.cursor.com",
    );
    // The box gateway EnsureSandBox hands out lives on this family.
    assert.equal(
      assertAllowedCredentialUrl("https://145d7c6d03c7434e75f0-pod-abc-1340.us12.cursorvm.com/"),
      "https://145d7c6d03c7434e75f0-pod-abc-1340.us12.cursorvm.com",
    );
    assert.throws(() => assertAllowedCredentialUrl("https://cursorvm.com.evil.example"), /Rejected gateway URL host/i);
  });
});

test("backend URLs reject cursorvm and loopback", () => {
  withEnv({ GROK_BOT_ALLOW_LOCAL_GATEWAY: "1", GROK_BOT_ALLOW_ANY_GATEWAY: null }, () => {
    assert.equal(
      assertAllowedCredentialUrl("https://api2.cursor.sh", { kind: "backend" }),
      "https://api2.cursor.sh",
    );
    assert.throws(
      () =>
        assertAllowedCredentialUrl("https://145d7c6d03c7434e75f0-pod-abc-1340.us12.cursorvm.com", {
          kind: "backend",
        }),
      /Rejected backend URL host/i,
    );
    assert.throws(
      () => assertAllowedCredentialUrl("http://127.0.0.1:1340", { kind: "backend" }),
      /EnsureSandBox backends must be https/i,
    );
  });
});

test("rejects http and non-cursor hosts by default", () => {
  withEnv({ GROK_BOT_ALLOW_LOCAL_GATEWAY: null, GROK_BOT_ALLOW_ANY_GATEWAY: null }, () => {
    assert.throws(() => assertAllowedCredentialUrl("http://api2.cursor.sh"), /only https/i);
    assert.throws(() => assertAllowedCredentialUrl("https://evil.example"), /Rejected gateway URL host/i);
    assert.throws(() => assertAllowedCredentialUrl("https://127.0.0.1:1340"), /GROK_BOT_ALLOW_LOCAL_GATEWAY/i);
    assert.throws(() => assertAllowedCredentialUrl("https://0.0.0.0:1340"), /Rejected gateway URL host/i);
  });
});

test("allows local gateways when opted in", () => {
  resetPolicyWarnings();
  withEnv({ GROK_BOT_ALLOW_LOCAL_GATEWAY: "1", GROK_BOT_ALLOW_ANY_GATEWAY: null }, () => {
    assert.equal(
      assertAllowedCredentialUrl("http://127.0.0.1:1340"),
      "http://127.0.0.1:1340",
    );
    assert.equal(
      assertAllowedCredentialUrl("http://localhost:1340/"),
      "http://localhost:1340",
    );
  });
});

test("ALLOW_ANY_GATEWAY bypasses host checks", () => {
  resetPolicyWarnings();
  withEnv({ GROK_BOT_ALLOW_ANY_GATEWAY: "true", GROK_BOT_ALLOW_LOCAL_GATEWAY: null }, () => {
    assert.equal(
      assertAllowedCredentialUrl("https://evil.example/path"),
      "https://evil.example/path",
    );
  });
});

test("test mode allows only loopback, for gateway and backend, and ignores escape hatches", () => {
  for (const env of [{ GROK_BOT_TEST: "1" }, { NODE_ENV: "test" }]) {
    withEnv({ GROK_BOT_ALLOW_ANY_GATEWAY: "1", GROK_BOT_ALLOW_LOCAL_GATEWAY: null, ...env }, () => {
      assert.equal(assertAllowedCredentialUrl("http://127.0.0.1:1340/"), "http://127.0.0.1:1340");
      assert.equal(assertAllowedCredentialUrl("http://localhost:1340", { kind: "backend" }), "http://localhost:1340");
      assert.throws(() => assertAllowedCredentialUrl("https://box.cursor.sh"), {
        message: 'Rejected gateway URL host "box.cursor.sh": test mode (GROK_BOT_TEST / NODE_ENV=test) only allows http(s) loopback gateways.',
      });
      assert.throws(() => assertAllowedCredentialUrl("https://api2.cursor.sh", { kind: "backend" }), {
        message: 'Rejected backend URL host "api2.cursor.sh": test mode (GROK_BOT_TEST / NODE_ENV=test) only allows http(s) loopback gateways.',
      });
      assert.throws(() => assertAllowedCredentialUrl("https://evil.example"), /^Error: Rejected gateway URL host "evil.example": test mode/);
      assert.throws(() => assertAllowedCredentialUrl("ws://127.0.0.1:1340"), /^Error: Rejected gateway URL host "127.0.0.1": test mode/);
    });
  }
});

test("redacts bearer, basic, cookie, and token-like fields", () => {
  const out = redactSecrets(
    'EnsureSandBox failed: 401 {"gatewayToken":"supersecret","gatewayPortToken":"portsec1","gateway_port_token":"portsec2","anyrunPortToken":"portsec3","anyrun_port_token":"portsec4","anyrunNetworkToken":"netsec1","networkToken":"netsec2","x-anyrun-network-token":"route","x-anyrun-port-token":"portjson"} ' +
      "X-Anyrun-Port-Token: portheader x-anyrun-port-token=porteq " +
      "Bearer abc.def-ghi+= authorization: Basic YWJjMTIz Cookie: sid=keepsecret Set-Cookie: a=b",
  );
  assert.match(out, /Bearer <redacted>/);
  assert.match(out, /gatewayToken":"<redacted>/);
  assert.match(out, /gatewayPortToken":"<redacted>/);
  assert.match(out, /x-anyrun-port-token":"<redacted>/);
  assert.match(out, /X-Anyrun-Port-Token: <redacted>/);
  assert.match(out, /x-anyrun-port-token=<redacted>/);
  assert.match(out, /authorization: <redacted>/i);
  assert.match(out, /Cookie: <redacted>/i);
  assert.match(out, /Set-Cookie: <redacted>/i);
  for (const leaked of [
    "supersecret",
    "portsec1",
    "portsec2",
    "portsec3",
    "portsec4",
    "netsec1",
    "netsec2",
    "portjson",
    "portheader",
    "porteq",
    "abc.def-ghi",
    "YWJjMTIz",
    "keepsecret",
  ]) {
    assert.equal(out.includes(leaked), false, `secret should be redacted: ${leaked}`);
  }
});
