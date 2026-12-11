import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createCreditPackStore } from "../credit-pack.mjs";
import {
  COMPACT_MCP_PATH,
  COMPACT_MCP_PUBLIC_URL,
  COMPACT_TOOL_NAMES,
  classifyCompactPath,
  compactDispatchHeaders,
  isGeneralCatalogQuery,
} from "../mcp-compact.mjs";

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "https://example.com/compact-read";
const PACK_URL = "https://agents.samedaydesk.com/credits/pack-100";
const CREDIT_SECRET = "compact-3tool-credit-secret";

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

function toolJson(result) {
  const text = result?.content?.[0]?.text;
  assert.equal(typeof text, "string");
  return JSON.parse(text);
}

test("compact dispatch stays on the allowlist and does not copy payment headers", () => {
  assert.equal(classifyCompactPath("/try/read").kind, "keyless");
  assert.equal(classifyCompactPath("/try/extract").requestPath, "/try/extract");
  assert.equal(classifyCompactPath("/health").requestPath, "/healthz");
  assert.equal(classifyCompactPath("/openapi.json").kind, "keyless");
  assert.equal(classifyCompactPath("/.well-known/mcp/server-card.json").kind, "keyless");
  assert.equal(classifyCompactPath("/enrich").kind, "paid");
  for (const blocked of [
    "https://evil.example/secret",
    "http://127.0.0.1/enrich",
    "https://agents.samedaydesk.com/enrich",
    "/wallet-enrich",
    "/read/../enrich",
    "//evil.example/read",
    "/credits/pack-100",
    "/%2e%2e/enrich",
    "/enrich?domain=example.com",
  ]) {
    assert.equal(classifyCompactPath(blocked).error, "path_not_allowed", blocked);
  }
  const headers = compactDispatchHeaders({ creditsToken: "v1.abc.def", forwardCredit: true });
  assert.deepEqual(headers, { accept: "application/json", "x-credit-token": "v1.abc.def" });
  assert.equal(compactDispatchHeaders({ creditsToken: "bad\ntoken", forwardCredit: true })["x-credit-token"], undefined);
  assert.equal(isGeneralCatalogQuery(""), true);
  assert.equal(isGeneralCatalogQuery("endpoints"), true);
  assert.equal(isGeneralCatalogQuery("enrich"), false);
});

test("new compact copy has no em dash", async () => {
  for (const file of ["mcp-compact.mjs", "test/mcp-compact-3tool.http.test.mjs"]) {
    const text = await readFile(path.join(cwd, file), "utf8");
    assert.equal(text.includes("\u2014"), false, file);
    assert.equal(text.includes("\u2013"), false, file);
  }
});

test("hosted compact MCP lists three tools and does not spend", { timeout: 90_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "mcp-compact-"));
  const minted = createCreditPackStore({ secret: CREDIT_SECRET, dataDir }).mint();
  const preloadPath = path.join(dataDir, "compact-fetch-hook.mjs");
  await writeFile(preloadPath, `
globalThis.__SAMEDAYDESK_EXTRACT_FETCH__ = async (input) => {
  const href = String(input?.url || input || "");
  if (!href.startsWith("https://example.com/")) throw new Error("unexpected fetch: " + href);
  const bytes = new TextEncoder().encode("<html><head><title>Compact</title></head><body><p>hello compact</p></body></html>");
  let delivered = false;
  return {
    status: 200,
    url: ${JSON.stringify(PAGE)},
    headers: { get: (name) => name.toLowerCase() === "content-type" ? "text/html" : null },
    body: { getReader() { return { async read() { if (delivered) return { done: true }; delivered = true; return { done: false, value: bytes }; }, async cancel() {} }; } },
  };
};
`, "utf8");
  const calls = { verify: 0, settle: 0 };
  const facilitator = createHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/supported") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        kinds: [{ network: "eip155:8453", scheme: "exact", x402Version: 2 }],
        extensions: [],
        signers: {},
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/verify") calls.verify += 1;
    if (req.method === "POST" && req.url === "/settle") calls.settle += 1;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "compact test facilitator must not verify or settle" }));
  });
  await new Promise((resolve, reject) => {
    facilitator.listen(0, "127.0.0.1", resolve);
    facilitator.once("error", reject);
  });
  const port = await unusedPort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      FACILITATOR: "xpay",
      FACILITATOR_URL: `http://127.0.0.1:${facilitator.address().port}`,
      MPP_SECRET_KEY: "compact-3tool-secret-compact-3tool-32",
      PUBLIC_URL: "https://agents.samedaydesk.com",
      ENRICH_PRICE: "$0.05",
      CREDIT_TOKEN_SECRET: CREDIT_SECRET,
      NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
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
  const client = new Client({ name: "compact-3tool", version: "0" });
  const legacy = new Client({ name: "legacy-mcp", version: "0" });
  const headerClient = new Client({ name: "compact-credit-header", version: "0" });
  t.after(async () => {
    await client.close().catch(() => {});
    await legacy.close().catch(() => {});
    await headerClient.close().catch(() => {});
    child.kill("SIGTERM");
    await new Promise((resolve) => facilitator.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${COMPACT_MCP_PATH}`)));
  assert.equal(client.getServerVersion().name, "x402-mcp-3tool");
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name), [...COMPACT_TOOL_NAMES]);
  for (const tool of listed.tools) assert.equal(tool.description.includes("\u2014"), false, tool.name);

  await legacy.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const legacyNames = (await legacy.listTools()).tools.map((tool) => tool.name);
  assert.ok(legacyNames.length > 3);
  assert.equal(legacyNames.includes("extract"), true);
  assert.equal(legacyNames.includes("enrich"), true);
  assert.equal(legacyNames.includes("search_endpoints"), false);
  const legacyDescriptor = await fetch(`${base}/mcp`).then((response) => response.json());
  assert.equal(legacyDescriptor.endpoint, "https://agents.samedaydesk.com/mcp");

  const method = await fetch(`${base}${COMPACT_MCP_PATH}`);
  const methodBody = await method.json();
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "POST");
  assert.equal(methodBody.error.code, -32000);
  assert.match(methodBody.error.message, /POST JSON-RPC to \/mcp\/compact/);

  const searched = toolJson(await client.callTool({ name: "search_endpoints", arguments: {} }));
  assert.equal(searched.general, true);
  assert.deepEqual(searched.endpoints.map((entry) => entry.id), ["read", "extract", "enrich", "credits_pack_100"]);
  const enrichHit = searched.endpoints.find((entry) => entry.id === "enrich");
  assert.equal(enrichHit.path, "/enrich");
  assert.equal(enrichHit.priceUsd, "$0.25");
  assert.equal(enrichHit.amountAtomicUsdc, "250000");
  assert.equal(searched.endpoints[0].tryPath, "/try/read");
  assert.equal(searched.endpoints[1].tryPath, "/try/extract");
  assert.equal(searched.endpoints[3].calls, 100);
  assert.equal(searched.endpoints[3].url, PACK_URL);
  const narrowed = toolJson(await client.callTool({ name: "search_endpoints", arguments: { query: "enrich" } }));
  assert.equal(narrowed.endpoints[0].id, "enrich");
  assert.equal(narrowed.endpoints[0].amountAtomicUsdc, "250000");

  const described = toolJson(await client.callTool({
    name: "describe_endpoint",
    arguments: { endpoint_id: "enrich" },
  }));
  assert.equal(described.method, "GET");
  assert.equal(described.path, "/enrich");
  assert.equal(described.priceUsd, "$0.25");
  assert.equal(described.amountAtomicUsdc, "250000");
  assert.equal(described.creditPackUrl, PACK_URL);
  assert.equal(described.try, null);
  assert.equal(described.parameters.some((parameter) => parameter.name === "domain"), true);
  assert.equal(described.schema.required.includes("domain"), true);
  const describedRead = toolJson(await client.callTool({
    name: "describe_endpoint",
    arguments: { path: "/read" },
  }));
  assert.equal(describedRead.amountAtomicUsdc, "50000");
  assert.equal(describedRead.try.path, "/try/read");
  assert.equal(describedRead.try.paymentRequired, false);

  const trial = toolJson(await client.callTool({
    name: "call_endpoint",
    arguments: { path: "/try/read", url: PAGE },
  }));
  assert.equal(trial.status, 200);
  assert.equal(trial.serverSigned, false);
  assert.equal(trial.serverSpentFunds, false);
  assert.equal(trial.body.ok, true);
  assert.equal(trial.charged, false);

  const health = toolJson(await client.callTool({ name: "call_endpoint", arguments: { path: "/health" } }));
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.prices.enrich, "$0.25");

  const cardCall = toolJson(await client.callTool({
    name: "call_endpoint",
    arguments: { path: "/.well-known/mcp/server-card.json" },
  }));
  assert.equal(cardCall.status, 200);
  assert.equal(cardCall.body.remotes[1].url, COMPACT_MCP_PUBLIC_URL);

  const unpaid = toolJson(await client.callTool({
    name: "call_endpoint",
    arguments: { endpoint_id: "enrich", domain: "example.com" },
  }));
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.amountAtomicUsdc, "250000");
  assert.equal(unpaid.quote.accepts[0].amount, "250000");
  assert.equal(unpaid.upgradePackUrl, PACK_URL);
  assert.equal(unpaid.creditPackUrl, PACK_URL);
  assert.equal(unpaid.charged, false);
  assert.equal(unpaid.serverSigned, false);
  assert.equal(unpaid.serverSpentFunds, false);

  for (const blocked of ["https://evil.example/secret", "/wallet-enrich", "/read/../healthz", "//evil.example/read"]) {
    const rejected = toolJson(await client.callTool({ name: "call_endpoint", arguments: { path: blocked } }));
    assert.equal(rejected.error, "path_not_allowed", blocked);
    assert.equal(rejected.serverSpentFunds, false);
  }
  const privatePage = toolJson(await client.callTool({
    name: "call_endpoint",
    arguments: { path: "/try/read", url: "http://127.0.0.1/secret" },
  }));
  assert.equal(privatePage.status, 400);
  assert.equal(privatePage.charged, false);
  assert.equal(privatePage.serverSigned, false);

  const credited = toolJson(await client.callTool({
    name: "call_endpoint",
    arguments: { path: "/read", url: PAGE, credits_token: minted.credit_token },
  }));
  assert.equal(credited.status, 200, JSON.stringify(credited));
  assert.equal(credited.serverSigned, false);
  assert.equal(credited.serverSpentFunds, false);
  assert.equal(credited.body.ok, true);
  const balance = await fetch(`${base}/credits/balance`, { headers: { "X-Credit-Token": minted.credit_token } });
  assert.equal((await balance.json()).remaining, 99);

  await headerClient.connect(new StreamableHTTPClientTransport(new URL(`${base}${COMPACT_MCP_PATH}`), {
    requestInit: {
      headers: {
        "X-Credits-Token": minted.credit_token,
        "payment-signature": "not-a-real-signature",
        authorization: "Bearer nope",
      },
    },
  }));
  const headerPaid = toolJson(await headerClient.callTool({
    name: "call_endpoint",
    arguments: { path: "/extract", url: PAGE },
  }));
  assert.equal(headerPaid.status, 200, JSON.stringify(headerPaid));
  assert.equal(headerPaid.serverSpentFunds, false);
  const balanceAfterHeader = await fetch(`${base}/credits/balance`, { headers: { "X-Credit-Token": minted.credit_token } });
  assert.equal((await balanceAfterHeader.json()).remaining, 98);
  const ignoredPayment = toolJson(await headerClient.callTool({
    name: "call_endpoint",
    arguments: { path: "/enrich", domain: "example.com" },
  }));
  assert.equal(ignoredPayment.status, 402);
  assert.equal(ignoredPayment.amountAtomicUsdc, "250000");
  assert.equal(calls.verify, 0);
  assert.equal(calls.settle, 0);

  const direct = await fetch(`${base}/enrich?domain=example.com`);
  const header = direct.headers.get("payment-required");
  assert.equal(direct.status, 402);
  assert.ok(header);
  assert.ok(Buffer.byteLength(header, "latin1") <= 6500);
  assert.equal(JSON.parse(Buffer.from(header, "base64").toString("utf8")).accepts[0].amount, "250000");
  await direct.body.cancel();

  const [card, registry, llms] = await Promise.all([
    fetch(`${base}/.well-known/mcp/server-card.json`).then((response) => response.json()),
    fetch(`${base}/.well-known/mcp.json`).then((response) => response.json()),
    fetch(`${base}/llms.txt`).then((response) => response.text()),
  ]);
  assert.equal(card.remotes[0].url, "https://agents.samedaydesk.com/mcp");
  assert.equal(card.remotes[1].url, COMPACT_MCP_PUBLIC_URL);
  assert.deepEqual(card._meta["com.samedaydesk/compact-mcp"].tools, [...COMPACT_TOOL_NAMES]);
  assert.equal(registry.remotes.length, 1);
  assert.equal(registry.remotes[0].url, "https://agents.samedaydesk.com/mcp");
  assert.match(llms, /\[Compact MCP\]\(https:\/\/agents\.samedaydesk\.com\/mcp\/compact\):/);
  assert.match(llms, /\$0\.25 USDC/);
  const compactLine = llms.split("\n").find((line) => line.includes("/mcp/compact"));
  assert.equal(compactLine.includes("\u2014"), false);
  assert.equal(compactLine.includes("\u2013"), false);
});
