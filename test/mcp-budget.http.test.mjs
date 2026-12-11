import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MCP_BUDGET_ACCEPT,
  MCP_BUDGET_ENDPOINTS,
  assembleMcpBudget,
  estimateTokens,
  initializeMessage,
  jsonRpcJsonText,
  percentReduction,
  toolsListMessage,
  utf8Bytes,
} from "../lib/mcp-budget.mjs";
import { unsignedFacilitator } from "./fixtures/unsigned-facilitator.mjs";

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPACT_NAMES = ["search_endpoints", "describe_endpoint", "call_endpoint"];

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.once("error", reject);
  });
}

test("budget math uses exact UTF-8 bytes and ceil(bytes / 4)", () => {
  const compactJson = "{\"tools\":[\"search_endpoints\",\"describe_endpoint\",\"call_endpoint\"]}";
  const fullJson = `${compactJson}${"x".repeat(5)}`;
  const snapshot = assembleMcpBudget(
    { tools: COMPACT_NAMES.map((name) => ({ name })), json: compactJson },
    { tools: [...COMPACT_NAMES, "extract"].map((name) => ({ name })), json: fullJson },
  );
  assert.equal(snapshot.compact.tool_count, 3);
  assert.deepEqual(snapshot.compact.tool_names, COMPACT_NAMES);
  assert.equal(snapshot.full.tool_count, 4);
  assert.equal(snapshot.compact.bytes, utf8Bytes(compactJson));
  assert.equal(snapshot.compact.bytes, Buffer.byteLength(compactJson, "utf8"));
  assert.equal(snapshot.full.bytes, Buffer.byteLength(fullJson, "utf8"));
  assert.ok(snapshot.compact.bytes < snapshot.full.bytes);
  assert.equal(snapshot.compact.tokens, Math.ceil(snapshot.compact.bytes / 4));
  assert.equal(snapshot.full.tokens, Math.ceil(snapshot.full.bytes / 4));
  assert.equal(snapshot.compact.tokens, estimateTokens(snapshot.compact.bytes));
  assert.equal(snapshot.savings.bytes, snapshot.full.bytes - snapshot.compact.bytes);
  assert.equal(snapshot.savings.tokens, snapshot.full.tokens - snapshot.compact.tokens);
  assert.equal(snapshot.savings.percent, percentReduction(snapshot.savings.bytes, snapshot.full.bytes));
  assert.equal(snapshot.savings.percent, Math.round((snapshot.savings.bytes / snapshot.full.bytes) * 10000) / 100);
  assert.deepEqual(snapshot.endpoints, MCP_BUDGET_ENDPOINTS);
  assert.equal(percentReduction(1, 3), 33.33);
  assert.equal(estimateTokens(1), 1);
  assert.equal(estimateTokens(4), 1);
  assert.equal(estimateTokens(5), 2);
});

test("tools/list JSON bytes follow the SSE data line or the raw JSON body", () => {
  const json = '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"search_endpoints"},{"name":"describe_endpoint"},{"name":"call_endpoint"}]}}';
  const sse = `event: message\ndata: ${json}\n\n`;
  assert.equal(jsonRpcJsonText(sse, "text/event-stream"), json);
  assert.equal(utf8Bytes(jsonRpcJsonText(sse, "text/event-stream")), Buffer.byteLength(json, "utf8"));
  assert.equal(jsonRpcJsonText(`${json}\n`, "application/json; charset=utf-8"), `${json}\n`);
  assert.equal(initializeMessage().method, "initialize");
  assert.equal(initializeMessage().params.protocolVersion, "2025-11-25");
  assert.equal(toolsListMessage().method, "tools/list");
  assert.equal(toolsListMessage().id, 2);
  assert.equal(MCP_BUDGET_ACCEPT, "application/json, text/event-stream");
});

test("new budget files have no em dash", async () => {
  for (const file of ["lib/mcp-budget.mjs", "test/mcp-budget.http.test.mjs"]) {
    const text = await readFile(path.join(cwd, file), "utf8");
    assert.equal(text.includes("\u2014"), false, file);
    assert.equal(text.includes("\u2013"), false, file);
  }
});

async function captureToolsListJson(origin, routePath) {
  const headers = {
    accept: MCP_BUDGET_ACCEPT,
    "content-type": "application/json",
  };
  const initRes = await fetch(`${origin}${routePath}`, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify(initializeMessage()),
  });
  assert.equal(initRes.status, 200, routePath);
  const initPayload = JSON.parse(jsonRpcJsonText(await initRes.text(), initRes.headers.get("content-type")));
  const version = initPayload.result.protocolVersion;
  assert.equal(typeof version, "string");
  const listRes = await fetch(`${origin}${routePath}`, {
    method: "POST",
    redirect: "error",
    headers: { ...headers, "mcp-protocol-version": version },
    body: JSON.stringify(toolsListMessage()),
  });
  assert.equal(listRes.status, 200, routePath);
  const json = jsonRpcJsonText(await listRes.text(), listRes.headers.get("content-type"));
  const payload = JSON.parse(json);
  assert.ok(payload.result.nextCursor == null, routePath);
  return { json, tools: payload.result.tools };
}

test("GET /mcp/budget.json reports live tools/list bytes", { timeout: 120_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "mcp-budget-"));
  const facilitator = await unsignedFacilitator(t);
  const port = await unusedPort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      ...facilitator,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      MPP_SECRET_KEY: "",
      PUBLIC_URL: "https://agents.samedaydesk.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2500)}`)), 30_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-50_000);
      if (!output.includes(`x402-merchant listening on :${port}`)) return;
      if (!output.includes("MCP compact: POST /mcp/compact (3 tools)")) return;
      if (!output.includes("MCP server:  POST /mcp (")) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`startup exited: code=${code} signal=${signal}\n${output.slice(-4000)}`));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2_000).unref();
    });
    await rm(dataDir, { recursive: true, force: true });
  });

  const response = await fetch(`${base}/mcp/budget.json`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /^application\/json\b/);
  assert.equal(response.headers.get("payment-required"), null);
  assert.deepEqual(Object.keys(body), ["compact", "full", "savings", "endpoints"]);
  assert.equal(body.compact.tool_count, 3);
  assert.deepEqual(body.compact.tool_names, COMPACT_NAMES);
  assert.ok(body.full.tool_count > body.compact.tool_count);
  assert.ok(body.compact.bytes < body.full.bytes);
  assert.ok(body.compact.bytes < 8_000);
  assert.equal(body.compact.tokens, Math.ceil(body.compact.bytes / 4));
  assert.equal(body.full.tokens, Math.ceil(body.full.bytes / 4));
  assert.equal(body.savings.bytes, body.full.bytes - body.compact.bytes);
  assert.equal(body.savings.tokens, body.full.tokens - body.compact.tokens);
  assert.equal(body.savings.percent, Math.round((body.savings.bytes / body.full.bytes) * 10000) / 100);
  assert.deepEqual(body.endpoints, MCP_BUDGET_ENDPOINTS);

  const compactWire = await captureToolsListJson(base, "/mcp/compact");
  const fullWire = await captureToolsListJson(base, "/mcp");
  assert.equal(body.compact.bytes, Buffer.byteLength(compactWire.json, "utf8"));
  assert.equal(body.compact.tool_count, compactWire.tools.length);
  assert.deepEqual(body.compact.tool_names, compactWire.tools.map((tool) => tool.name));
  assert.equal(body.full.bytes, Buffer.byteLength(fullWire.json, "utf8"));
  assert.equal(body.full.tool_count, fullWire.tools.length);

  const descriptor = await fetch(`${base}/mcp`);
  assert.equal(descriptor.status, 200);
  assert.equal((await descriptor.json()).endpoint, "https://agents.samedaydesk.com/mcp");
  const compactGet = await fetch(`${base}/mcp/compact`);
  assert.equal(compactGet.status, 405);
});
