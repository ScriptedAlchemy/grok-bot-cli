import test from "node:test";
import assert from "node:assert/strict";
import {
  headersFromEnsureSandbox,
  mergeGatewayHeaders,
  parseGatewayHeaders,
  requestHeaders,
} from "../src/core/headers.js";

test("parses env JSON headers", () => {
  const headers = parseGatewayHeaders('{"X-Anyrun-Network-Token":"abc","empty":""}');
  assert.deepEqual(headers, { "x-anyrun-network-token": "abc" });
});

test("reads EnsureSandBox gatewayHeaders", () => {
  const headers = headersFromEnsureSandbox({
    gatewayHeaders: { "X-Anyrun-Network-Token": "from-ensure" },
  });
  assert.equal(headers["x-anyrun-network-token"], "from-ensure");
});

test("reads EnsureSandBox token field", () => {
  const headers = headersFromEnsureSandbox({ anyrunNetworkToken: "field-token" });
  assert.equal(headers["x-anyrun-network-token"], "field-token");
});

test("maps EnsureSandBox gatewayPortToken aliases to x-anyrun-port-token", () => {
  assert.deepEqual(
    headersFromEnsureSandbox({ gatewayPortToken: "port-camel" }),
    { "x-anyrun-port-token": "port-camel" },
  );
  assert.deepEqual(
    headersFromEnsureSandbox({ gateway_port_token: "port-snake" }),
    { "x-anyrun-port-token": "port-snake" },
  );
  assert.deepEqual(
    headersFromEnsureSandbox({ anyrunPortToken: "anyrun-camel" }),
    { "x-anyrun-port-token": "anyrun-camel" },
  );
  assert.deepEqual(
    headersFromEnsureSandbox({ anyrun_port_token: "anyrun-snake" }),
    { "x-anyrun-port-token": "anyrun-snake" },
  );
});

test("merges gatewayHeaders with gatewayPortToken and anyrunNetworkToken without overwriting explicit headers", () => {
  assert.deepEqual(
    headersFromEnsureSandbox({
      gatewayHeaders: { "X-Anyrun-Network-Token": "from-headers" },
      gatewayPortToken: "from-port-field",
    }),
    {
      "x-anyrun-network-token": "from-headers",
      "x-anyrun-port-token": "from-port-field",
    },
  );
  assert.deepEqual(
    headersFromEnsureSandbox({
      anyrunNetworkToken: "net-tok",
      gatewayPortToken: "port-tok",
    }),
    {
      "x-anyrun-network-token": "net-tok",
      "x-anyrun-port-token": "port-tok",
    },
  );
  assert.deepEqual(
    headersFromEnsureSandbox({
      gatewayHeaders: { "X-Anyrun-Port-Token": "explicit-port" },
      gatewayPortToken: "fallback-port",
    }),
    {
      "x-anyrun-port-token": "explicit-port",
    },
  );
});

test("env headers override EnsureSandBox", () => {
  const headers = mergeGatewayHeaders(
    { "x-anyrun-network-token": "ensure", "x-anyrun-port-token": "ensure-port" },
    { "x-anyrun-network-token": "env" },
  );
  assert.equal(headers["x-anyrun-network-token"], "env");
  assert.equal(headers["x-anyrun-port-token"], "ensure-port");
});

test("request headers keep routing and port headers", () => {
  const headers = requestHeaders({
    gatewayToken: "gw",
    gatewayHeaders: {
      "x-anyrun-network-token": "route",
      "x-anyrun-port-token": "port-route",
    },
  });
  assert.equal(headers["x-anyrun-network-token"], "route");
  assert.equal(headers["x-anyrun-port-token"], "port-route");
  assert.match(headers.authorization, /^Bearer /);
});

test("empty env JSON is a no-op", () => {
  assert.deepEqual(parseGatewayHeaders(""), {});
  assert.deepEqual(parseGatewayHeaders(undefined), {});
});
