// Mounted producer, transport, and consumer check for the registered MCP
// inventory. Optional tools follow explicit flags. The free page-comparison
// route stays a separate one-tool consumer. No paid call, signer, or settle.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as LegacyTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as CurrentClient, SdkError } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport as CurrentTransport } from "@modelcontextprotocol/client";
import { compareMcpCatalog } from "./mcp-catalog-projection.mjs";
import { PAGE_CHANGE_MCP_PATH, PAGE_CHANGE_MCP_TOOL } from "./page-change-mcp.mjs";
import { canonicalMcpFunnelRow } from "./mcp-funnel.mjs";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const CURRENT_PROTOCOL = "2026-07-28";
const ALWAYS_FREE = ["careers_board_cold", "report_caller_result", "trial_read", "recover_paid_result"];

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

function startFacilitator() {
  const calls = [];
  let releaseSupported;
  const supportedGate = new Promise(resolve => { releaseSupported = resolve; });
  const server = createHttpServer(async (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url === "/supported") {
      await supportedGate;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        kinds: [{ network: "eip155:8453", scheme: "exact", x402Version: 2 }],
        extensions: [],
        signers: {},
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ isValid: false, success: false }));
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve({
      calls,
      releaseSupported,
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => server.close(done)),
    }));
    server.once("error", reject);
  });
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  child.kill("SIGTERM");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function startMerchant(flags) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "mcp-catalog-"));
  const facilitator = await startFacilitator();
  const port = await unusedPort();
  const paidCount = 23 + (flags.extractBatch ? 1 : 0) + (flags.lockfile ? 1 : 0);
  const child = spawn(process.execPath, ["--max-old-space-size=512", "server.js"], {
    cwd,
    env: {
      ...process.env,
      NODE_OPTIONS: "--max-old-space-size=512",
      PORT: String(port),
      NETWORK: "eip155:8453",
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      FACILITATOR: "xpay",
      FACILITATOR_URL: facilitator.url,
      MPP_SECRET_KEY: "",
      COMMERCE_INTERNAL_TOKEN: "gateway-fixture-internal-token-has-32-bytes",
      PUBLIC_URL: "https://agents.samedaydesk.com",
      EXTRACT_BATCH_ENABLED: flags.extractBatch ? "1" : "",
      LOCKFILE_PIN_DELTA_ENABLED: flags.lockfile ? "1" : "",
      PAGE_CHANGE_HTTP_ENABLED: flags.pageChange ? "1" : "",
      PAGE_CHANGE_SOURCE_COMMIT: "",
      SOURCE_COMMIT: "",
      RAILWAY_GIT_COMMIT_SHA: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let startupProbe = null;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`merchant startup timed out: ${output.slice(-2000)}`)), 40000);
      const onData = (chunk) => {
        output = `${output}${chunk}`.slice(-80000);
        if (!startupProbe && output.includes(`x402-merchant listening on :${port}`)) {
          startupProbe = fetch(`http://127.0.0.1:${port}/mcp`, { headers: { "X-Pilot-QA": "1" } }).then(async (response) => ({
            status: response.status,
            cacheControl: response.headers.get("cache-control"),
            body: await response.json(),
          })).catch((error) => ({ error: String(error && error.message || error) })).finally(facilitator.releaseSupported);
        }
        if (output.includes(`MCP server:  POST /mcp (${paidCount} paid tools)`)) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`merchant exited early code=${code} signal=${signal}\n${output.slice(-4000)}`));
      });
    });
  } catch (error) {
    facilitator.releaseSupported();
    await stopChild(child);
    await facilitator.close();
    await rm(dataDir, { recursive: true, force: true });
    throw error;
  }
  return {
    base: `http://127.0.0.1:${port}`,
    dataDir,
    paidCount,
    startupProbe,
    facilitator,
    async close() {
      await stopChild(child);
      await facilitator.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function connectLegacy(url) {
  const client = new LegacyClient({ name: "catalog-legacy", version: "1.30.0" });
  const transport = new LegacyTransport(new URL(url));
  await client.connect(transport);
  return {
    client,
    close: async () => client.close(),
  };
}

async function connectCurrent(url) {
  const client = new CurrentClient({ name: "catalog-current", version: "2.4.0" }, {
    versionNegotiation: { mode: { pin: CURRENT_PROTOCOL } },
  });
  const transport = new CurrentTransport(new URL(url));
  await client.connect(transport);
  return {
    client,
    protocol: () => client.getNegotiatedProtocolVersion(),
    close: async () => client.close(),
  };
}

function expectConfigured(descriptor, listed, flags) {
  const freeNames = [...(flags.pageChange ? ["page_change"] : []), ...ALWAYS_FREE];
  assert.equal(descriptor.registered, true);
  assert.equal(descriptor.mountState, "ready");
  assert.equal(descriptor.paidToolCount, 25 + (flags.extractBatch ? 1 : 0) + (flags.lockfile ? 1 : 0));
  assert.equal(descriptor.toolCount, descriptor.paidToolCount + freeNames.length);
  assert.deepEqual(descriptor.tools.filter((tool) => tool.charged === false).map((tool) => tool.name), freeNames);
  assert.equal(descriptor.tools.some((tool) => tool.name === "extract_batch"), flags.extractBatch === true);
  assert.equal(descriptor.tools.some((tool) => tool.name === "lockfile_pin_delta"), flags.lockfile === true);
  assert.equal(descriptor.tools.some((tool) => tool.name === PAGE_CHANGE_MCP_TOOL), false);
  const agreement = compareMcpCatalog(descriptor, listed);
  assert.equal(agreement.ok, true, JSON.stringify(agreement.differences));
  const byName = new Map(listed.map((tool) => [tool.name, tool]));
  const freeAnnotations = {
    page_change: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    careers_board_cold: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    report_caller_result: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    trial_read: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    recover_paid_result: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
  for (const row of descriptor.tools) {
    const tool = byName.get(row.name);
    assert.match(tool.title, /[A-Za-z]/, row.name);
    const readOnlyPaid = row.name === "sep2127_audit" || row.name === "x402_budget_audit";
    const effects = row.charged
      ? (readOnlyPaid
        ? { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
        : { readOnlyHint: false, destructiveHint: true, openWorldHint: true })
      : freeAnnotations[row.name];
    assert.ok(effects, row.name);
    assert.deepEqual(tool.annotations, { title: tool.title, ...effects }, row.name);
  }
  assert.equal(byName.get("recover_paid_result").title, "Recover Paid Result");
  assert.equal(Boolean(byName.get("trial_read").outputSchema), true);
  assert.equal(byName.get("trial_read").outputSchema.properties.charged.const, false);
  assert.equal(Boolean(byName.get("extract").outputSchema), true);
  assert.equal(byName.get("extract").outputSchema.type, "object");
  assert.equal(Boolean(byName.get("careers_board_cold").outputSchema), false);
  assert.equal(Boolean(byName.get("recover_paid_result").outputSchema), false);
  if (flags.pageChange) assert.equal(Boolean(byName.get("page_change").outputSchema), false);
  const stale = {
    ...descriptor,
    toolCount: descriptor.paidToolCount,
    tools: descriptor.tools.filter((tool) => tool.charged),
  };
  const staleResult = compareMcpCatalog(stale, listed);
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.differences.some((item) => item.code === "count"), true);
  const missing = listed.filter((tool) => tool.name !== "recover_paid_result");
  assert.equal(compareMcpCatalog(descriptor, missing).ok, false);
  const unexpected = [...listed, { name: PAGE_CHANGE_MCP_TOOL, outputSchema: { type: "object" }, _meta: { samedaydesk: { charged: false } } }];
  const falseTool = compareMcpCatalog(descriptor, unexpected);
  assert.equal(falseTool.differences.some((item) => item.code === "names" && item.missing.includes(PAGE_CHANGE_MCP_TOOL)), true);
}

async function assertUnrelatedConsumers(merchant) {
  const extract = await fetch(`${merchant.base}/extract?url=https%3A%2F%2Fexample.com`);
  assert.equal(extract.status, 402);
  const openapi = await fetch(`${merchant.base}/openapi.json`).then((response) => response.json());
  assert.ok(openapi.paths["/extract"].get["x-payment-info"]);
  const actions = await fetch(`${merchant.base}/api/actions`).then((response) => response.json());
  assert.equal(actions.actions.length, merchant.paidCount);
  const home = await fetch(merchant.base, { headers: { accept: "text/html" } });
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.equal(html.includes("toolCount"), false);
  assert.equal(html.includes("paidToolCount"), false);
  assert.equal(html.includes("recover_paid_result"), false);
  const freeGet = await fetch(`${merchant.base}${PAGE_CHANGE_MCP_PATH}`);
  assert.equal(freeGet.status, 405);
  const freeList = await connectLegacy(`${merchant.base}${PAGE_CHANGE_MCP_PATH}`);
  try {
    const listed = await freeList.client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name), [PAGE_CHANGE_MCP_TOOL]);
    assert.equal(Boolean(listed.tools[0].outputSchema), true);
  } finally {
    await freeList.close();
  }
  const pinnedFree = new CurrentClient({ name: "catalog-free-pin", version: "2.4.0" }, {
    versionNegotiation: { mode: { pin: CURRENT_PROTOCOL } },
  });
  await assert.rejects(
    () => pinnedFree.connect(new CurrentTransport(new URL(`${merchant.base}${PAGE_CHANGE_MCP_PATH}`))),
    (error) => error instanceof SdkError && error.code === "ERA_NEGOTIATION_FAILED",
  );
  await pinnedFree.close().catch(() => {});
}

async function checkConfiguration(flags, { negotiate = false } = {}) {
  const merchant = await startMerchant(flags);
  try {
    const startup = await merchant.startupProbe;
    assert.equal(startup.error, undefined);
    assert.equal(startup.status, 200);
    assert.notEqual(startup.body.mountState, "ready");
    assert.equal(startup.cacheControl, "no-store");
    assert.equal(startup.body.registered, false);
    const descriptorResponse = await fetch(`${merchant.base}/mcp`);
    assert.equal(descriptorResponse.headers.get("cache-control"), "public, max-age=300");
    const descriptor = await descriptorResponse.json();
    const legacy = await connectLegacy(`${merchant.base}/mcp`);
    try {
      const listed = await legacy.client.listTools();
      expectConfigured(descriptor, listed.tools, flags);
      const refused = await fetch(`${merchant.base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "X-Pilot-QA": "1" },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":',
      });
      assert.equal(refused.status, 400);
      assert.deepEqual(await refused.json(), { ok: false, error: "invalid_json", charged: false });
      assert.deepEqual((await legacy.client.listTools()).tools, listed.tools);
    } finally {
      await legacy.close();
    }
    if (negotiate) {
      const current = await connectCurrent(`${merchant.base}/mcp`);
      try {
        assert.equal(current.protocol(), CURRENT_PROTOCOL);
        const listed = await current.client.listTools();
        const againResponse = await fetch(`${merchant.base}/mcp`);
        assert.equal(againResponse.headers.get("cache-control"), "public, max-age=300");
        const again = await againResponse.json();
        expectConfigured(again, listed.tools, flags);
      } finally {
        await current.close();
      }
    }
    await assertUnrelatedConsumers(merchant);
    assert.equal(merchant.facilitator.calls.some((call) => call.startsWith("POST /settle")), false);
    assert.equal(merchant.facilitator.calls.some((call) => call.startsWith("POST /verify")), false);
  } finally {
    await merchant.close();
  }
}

test("default, full, and free-only catalogs agree across GET and tools/list", { timeout: 180000 }, async () => {
  await checkConfiguration({}, { negotiate: true });
  await checkConfiguration({ extractBatch: true, lockfile: true, pageChange: true }, { negotiate: true });
});

test("the mounted funnel records real RPC outcomes, batches and authenticated QA without private values", { timeout: 60_000 }, async (t) => {
  const merchant = await startMerchant({ extractBatch: true, lockfile: true, pageChange: true });
  t.after(() => merchant.close());
  const call = (body, headers = {}) => fetch(`${merchant.base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "X-Pilot-QA": "1", ...headers },
    body: JSON.stringify(body),
  });
  const getRows = async () => {
    const text = await readFile(path.join(merchant.dataDir, "commerce-events.ndjson"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    const rows = text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      .map(canonicalMcpFunnelRow).filter(Boolean);
    return { rows, text };
  };
  const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const initialize = (name, version) => rpc("fixture-private-rpc-id", "initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version },
  });
  const initResults = await Promise.all([
    call(initialize("Cursor", "1.2.3")),
    call(initialize("Claude-User", "fixture-private-version"), {
      "x-samedaydesk-internal": "gateway-fixture-internal-token-has-32-bytes",
      "x-samedaydesk-validation-marker": "fixture-private-marker-0123456789",
    }),
  ]);
  for (const result of initResults) {
    assert.equal(result.status, 200);
    assert.match(await result.text(), /2025-11-25/);
  }
  const batch = await call([
    rpc("fixture-private-list", "tools/list"),
    rpc("fixture-private-call", "tools/call", { name: "careers_board_cold" }),
    rpc("fixture-private-unknown", "tools/call", { name: "fixture_private_tool", arguments: { prompt: "fixture-private-prompt" } }),
  ]);
  assert.equal(batch.status, 200);
  const batchBody = await batch.text();
  assert.match(batchBody, /fixture-private-list/);
  assert.match(batchBody, /fixture-private-unknown/);
  const notice = await call(rpc(undefined, "notifications/initialized"));
  assert.equal(notice.status, 202);

  const quote = await call(rpc("fixture-private-quote", "tools/call", { name: "extract", arguments: { url: "https://example.com/" } }));
  assert.equal(quote.status, 200);
  assert.match(await quote.text(), /402|payment.required/i);
  const unknown = await call(rpc("fixture-private-unknown-single", "tools/call", { name: "fixture_private_tool" }));
  assert.equal(unknown.status, 200);
  assert.equal((await unknown.json()).error.code, -32602);
  const current = await connectCurrent(`${merchant.base}/mcp`);
  try { assert.equal((await current.client.listTools()).tools.length, 30); }
  finally { await current.close(); }
  const versionRefusal = await call(rpc("fixture-private-unsupported", "tools/list"), { "mcp-protocol-version": "2099-01-01" });
  assert.equal(versionRefusal.status, 400);
  await versionRefusal.arrayBuffer();
  const recovery = await call(rpc("fixture-private-recovery", "tools/list"), { "mcp-protocol-version": "2025-06-18" });
  assert.equal(recovery.status, 200);
  await recovery.arrayBuffer();

  let received;
  for (let n = 0; n < 100; n++) {
    received = await getRows();
    if (received.rows.length >= 9 && received.rows.some(row => row.entries.some(entry => entry.protocol === CURRENT_PROTOCOL))) break;
    await pause(25);
  }
  const { rows, text } = received;
  assert.equal(rows.length, 9);
  assert.doesNotMatch(text, /fixture.private|internal-token|https:\/\/example\.com|1\.2\.3/);
  const initializers = rows.filter(row => row.entries[0].method === "initialize");
  assert.deepEqual(initializers.map(row => [row.entries[0].declaredClient, row.entries[0].clientVersion, row.originClass, row.validationMarkerVerified]).sort(), [
    ["Claude-User", "unrecognized", "internal", true],
    ["Cursor", "versioned", "external", false],
  ]);
  assert.ok(rows.every(row => row.entries.every(entry => entry.method === "initialize" || entry.declaredClient === "unknown")));
  assert.deepEqual(rows.find(row => row.batch).entries.map(entry => [entry.unit, entry.method, entry.tool, entry.outcome]), [
    ["batch_member", "tools/list", null, "ok"],
    ["batch_member", "tools/call", "careers_board_cold", "ok"],
    ["batch_member", "tools/call", "unknown_tool", "tool_error"],
  ]);
  assert.ok(rows.some(row => row.entries.some(entry => entry.unit === "notification" && entry.outcome === "notification_accepted")));
  assert.ok(rows.some(row => row.entries.some(entry => entry.tool === "extract" && entry.outcome === "payment_required")));
  assert.ok(rows.some(row => row.entries.some(entry => entry.method === "tools/list" && entry.protocol === CURRENT_PROTOCOL && entry.outcome === "ok")));
  assert.ok(rows.some(row => row.entries.some(entry => entry.method === "tools/list" && entry.protocol === "unknown" && entry.outcome === "http_refusal")));
  assert.ok(rows.some(row => row.entries.some(entry => entry.method === "tools/list" && entry.protocol === "2025-06-18" && entry.outcome === "ok")));
  const summary = await fetch(`${merchant.base}/v0/commerce-demand.json?days=1`, { headers: { "X-Pilot-QA": "1" } }).then(r => r.json());
  assert.equal(summary.mcpFunnel.populations.external.observedHttpRequests, 8);
  assert.equal(summary.mcpFunnel.populations.external.batchMembers, 3);
  assert.equal(summary.mcpFunnel.populations.external.notifications, 1);
  assert.equal(summary.mcpFunnel.populations.internal.authenticatedValidationRequests, 1);
  assert.equal(summary.mcpFunnel.is_receipt, false);
  assert.equal(summary.mcpFunnel.handoffIssuance, "not_instrumented");
  assert.equal(merchant.facilitator.calls.some(entry => /(?:verify|settle)/.test(entry)), false);
});
