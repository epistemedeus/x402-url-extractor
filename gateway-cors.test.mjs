import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";

import {
  BROWSER_AGENT_CORS_ALLOW_HEADERS,
  BROWSER_AGENT_CORS_ALLOW_METHODS,
  BROWSER_AGENT_CORS_ALLOW_ORIGIN,
  BROWSER_AGENT_CORS_MAX_AGE,
  BROWSER_AGENT_CORS_PATHS,
  GATEWAY_PAYMENT_EXPOSE_HEADERS,
  browserAgentCorsMiddleware,
  createBrowserAgentCorsMiddleware,
  createBrowserAgentCorsPolicy,
  declarePaidBrowserCors,
  isBrowserAgentCorsPath,
} from "./gateway-cors.mjs";

const PAID_PREFLIGHT_ALLOW_HEADERS = "content-type, payment-signature, x-payment, x-payment-signature, authorization, idempotency-key, payment-required, payment-response";

const cwd = path.dirname(fileURLToPath(import.meta.url));

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.once("error", reject);
  });
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
}

test("browser agent CORS paths are the gateway discovery surfaces only", () => {
  assert.deepEqual(BROWSER_AGENT_CORS_PATHS, [
    "/mcp",
    "/a2a/message:send",
    "/.well-known/agent-card.json",
    "/.well-known/agent.json",
    "/openapi.json",
    "/llms.txt",
    "/skill.md",
    "/.well-known/x402",
  ]);
  assert.equal(isBrowserAgentCorsPath("/mcp"), true);
  assert.equal(isBrowserAgentCorsPath("/mcp?x=1"), true);
  assert.equal(isBrowserAgentCorsPath("/SKILL.md"), false);
  assert.equal(isBrowserAgentCorsPath("/.well-known/x402.json"), false);
  assert.equal(isBrowserAgentCorsPath("/extract"), false);
  assert.equal(isBrowserAgentCorsPath("/mcp/extra"), false);
  assert.equal(isBrowserAgentCorsPath("/a2a/message:send"), true);
  assert.equal(isBrowserAgentCorsPath("/a2a/message:stream"), false);
  assert.equal(isBrowserAgentCorsPath("/a2a/message:send/"), false);
});

test("seeded credentialed wildcard is rejected", () => {
  assert.throws(
    () => createBrowserAgentCorsPolicy({ allowCredentials: true }),
    /refusing Access-Control-Allow-Credentials with Access-Control-Allow-Origin \*/,
  );
  const policy = createBrowserAgentCorsPolicy();
  assert.equal(policy.allowOrigin, "*");
  assert.equal(policy.allowCredentials, false);
  assert.equal(policy.allowMethods, "GET, POST, OPTIONS");
  assert.equal(policy.allowHeaders, "content-type");
  assert.equal(policy.maxAge, "86400");
  for (const name of ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "X-PAYMENT-RESPONSE"]) {
    assert.equal(policy.exposeHeaders.includes(name), true, name);
  }
});

test("paid OPTIONS preflight allows payment-signature, payment-required, and payment-response", async () => {
  const document = {
    paths: {
      "/extract": { get: { operationId: "getExtract", responses: { "200": {}, "402": {} } } },
      "/extract/batch": { post: { operationId: "postExtractBatch", responses: { "200": {}, "402": {} } } },
    },
  };
  const routes = declarePaidBrowserCors(document);
  assert.equal(routes.get("/extract"), "GET, HEAD, OPTIONS");
  assert.equal(routes.get("/extract/batch"), "POST, OPTIONS");

  const app = express();
  app.use(createBrowserAgentCorsMiddleware({ paidMethods: (path) => routes.get(path) }));
  app.use((_req, res) => res.status(402).end());
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const requested = "payment-signature, payment-required, payment-response";
    const preflight = await fetch(`${base}/extract?url=https%3A%2F%2Fexample.com`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://browser.example",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": requested,
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(await preflight.text(), "");
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
    assert.equal(preflight.headers.get("access-control-max-age"), BROWSER_AGENT_CORS_MAX_AGE);
    assert.equal(preflight.headers.get("access-control-expose-headers"), GATEWAY_PAYMENT_EXPOSE_HEADERS.join(", "));
    const allow = preflight.headers.get("access-control-allow-headers");
    assert.equal(allow, PAID_PREFLIGHT_ALLOW_HEADERS);
    const names = allow.toLowerCase().split(/,\s*/);
    for (const name of ["payment-signature", "payment-required", "payment-response"]) {
      assert.equal(names.includes(name), true, `${name} missing from ${allow}`);
    }

    const batch = await fetch(`${base}/extract/batch`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://browser.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "payment-signature,payment-required,payment-response",
      },
    });
    assert.equal(batch.status, 204);
    assert.equal(await batch.text(), "");
    assert.equal(batch.headers.get("access-control-allow-methods"), "POST, OPTIONS");
    assert.equal(batch.headers.get("access-control-allow-headers"), PAID_PREFLIGHT_ALLOW_HEADERS);

    const discovery = await fetch(`${base}/openapi.json`, { method: "OPTIONS" });
    assert.equal(discovery.status, 204);
    assert.equal(discovery.headers.get("access-control-allow-headers"), BROWSER_AGENT_CORS_ALLOW_HEADERS);
    assert.equal(discovery.headers.get("access-control-allow-methods"), BROWSER_AGENT_CORS_ALLOW_METHODS);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  for (const path of ["/extract", "/extract/batch"]) {
    const options = document.paths[path].options.responses["204"];
    assert.equal(options.description, "Unpaid browser preflight");
    assert.equal(options.headers["Access-Control-Allow-Headers"].schema.const, PAID_PREFLIGHT_ALLOW_HEADERS);
    assert.equal(options.headers["Access-Control-Expose-Headers"].schema.const, GATEWAY_PAYMENT_EXPOSE_HEADERS.join(", "));
    assert.equal(options.headers["Access-Control-Allow-Methods"].schema.const, routes.get(path));
  }
});

test("preflight is 204 and a later credentials header is dropped", async () => {
  const app = express();
  app.use(browserAgentCorsMiddleware);
  app.use((req, res) => {
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("PAYMENT-REQUIRED", "challenge");
    res.status(402).json({ ok: false });
  });
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const preflight = await fetch(`${base}/openapi.json`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://browser.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(await preflight.text(), "");
    assert.equal(preflight.headers.get("access-control-allow-origin"), BROWSER_AGENT_CORS_ALLOW_ORIGIN);
    assert.equal(preflight.headers.get("access-control-allow-methods"), BROWSER_AGENT_CORS_ALLOW_METHODS);
    assert.equal(preflight.headers.get("access-control-allow-headers"), BROWSER_AGENT_CORS_ALLOW_HEADERS);
    assert.equal(preflight.headers.get("access-control-max-age"), BROWSER_AGENT_CORS_MAX_AGE);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    assert.equal(preflight.headers.get("access-control-expose-headers").includes("PAYMENT-REQUIRED"), true);

    const paid = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(paid.status, 402);
    assert.equal(paid.headers.get("payment-required"), "challenge");
    assert.equal(paid.headers.get("access-control-allow-origin"), "*");
    assert.equal(paid.headers.get("access-control-allow-credentials"), null);
    for (const name of GATEWAY_PAYMENT_EXPOSE_HEADERS) {
      assert.equal(paid.headers.get("access-control-expose-headers").includes(name), true, name);
    }

    const other = await fetch(`${base}/extract`, { method: "OPTIONS" });
    assert.equal(other.headers.get("access-control-allow-origin"), null);
    assert.notEqual(other.status, 204);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("live gateway preflight, discovery GET, and unpaid 402 stay intact", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "samedaydesk-gateway-cors-"));
  const port = await unusedPort();
  const facilitator = await unsignedFacilitator(t);
  const child = spawn(process.execPath, ["--import", "./test/independent-recovery-preload.mjs", "server.js"], {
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
  const listening = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 20_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-20_000);
      if (!output.includes(`x402-merchant listening on :${port}`) || !output.includes("MCP server:  POST /mcp")) return;
      clearTimeout(timer);
      resolve(true);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`startup exited before listening: code=${code} signal=${signal}\n${output.slice(-4000)}`));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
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

  assert.equal(await listening, true);
  const base = `http://127.0.0.1:${port}`;

  for (const route of BROWSER_AGENT_CORS_PATHS) {
    const preflight = await fetch(`${base}${route}`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204, route);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    const a2a = route === "/a2a/message:send";
    assert.equal(preflight.headers.get("access-control-allow-methods"), a2a ? "POST, OPTIONS" : "GET, POST, OPTIONS");
    const allowedHeaders = preflight.headers.get("access-control-allow-headers");
    assert.equal(allowedHeaders, a2a ? "content-type, a2a-version"
      : route === "/mcp" ? "content-type, mcp-protocol-version" : "content-type");
    assert.equal(preflight.headers.get("access-control-max-age"), "86400");
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null, route);
    const exposed = preflight.headers.get("access-control-expose-headers");
    assert.equal(exposed, a2a ? null : GATEWAY_PAYMENT_EXPOSE_HEADERS.join(", "), route);
  }

  const card = await fetch(`${base}/.well-known/agent-card.json`);
  assert.equal(card.status, 200);
  assert.equal(card.headers.get("access-control-allow-origin"), "*");
  assert.equal(card.headers.get("access-control-allow-credentials"), null);
  const body = await card.json();
  assert.equal(typeof body.name, "string");

  const challenge = await fetch(`${base}/extract?url=https%3A%2F%2Fexample.com`);
  assert.equal(challenge.status, 402);
  assert.ok(challenge.headers.get("payment-required"));
  assert.equal(challenge.headers.get("access-control-allow-credentials"), null);

  const alias = await fetch(`${base}/.well-known/x402.json`, { method: "OPTIONS" });
  assert.equal(alias.headers.get("access-control-allow-origin"), null);

  const origin = "https://browser.example";
  const a2aUrl = new URL(body.supportedInterfaces[0].url);
  assert.equal(body.supportedInterfaces[0].protocolBinding, "HTTP+JSON");
  const a2aPath = `${a2aUrl.pathname}/message:send`;
  const a2aVersion = body.supportedInterfaces[0].protocolVersion;
  const a2aPreflight = await fetch(base + a2aPath, { method: "OPTIONS", headers: {
    origin, "access-control-request-method": "POST", "access-control-request-headers": "a2a-version,content-type",
  } });
  assert.equal(a2aPreflight.status, 204);
  assert.equal(a2aPreflight.headers.get("access-control-allow-headers"), "content-type, a2a-version");
  const send = (version) => fetch(base + a2aPath, { method: "POST", headers: {
    origin, "a2a-version": version, "content-type": "application/a2a+json",
  }, body: JSON.stringify({ message: { messageId: "public-browser-catalog", role: "ROLE_USER", parts: [{ text: "List paid actions" }] } }) });
  const a2aResult = await send(a2aVersion);
  assert.equal(a2aResult.status, 200);
  assert.equal(a2aResult.headers.get("access-control-allow-origin"), "*");
  assert.equal(a2aResult.headers.get("access-control-allow-credentials"), null);
  assert.equal(a2aResult.headers.get("payment-response"), null);
  assert.match(a2aResult.headers.get("content-type"), /^application\/a2a\+json\b/);
  const a2aBody = await a2aResult.json();
  assert.equal(a2aBody.message.role, "ROLE_AGENT");
  assert.equal(a2aBody.message.parts[0].data.actions.find((action) => action.route === "/extract").priceAtomicUsdc, "50000");
  const unsupported = await send("0.3");
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual((await unsupported.json()).supportedVersions, ["1.0"]);

  const post = (message, headers = {}) => fetch(`${base}/mcp`, {
    method: "POST", headers: { origin, "content-type": "application/json",
      accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(message),
  });
  async function readRpc(response) {
    const body = await response.text();
    if (!response.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(body);
    const data = body.split(/\r?\n/).find((line) => line.startsWith("data: "));
    assert.ok(data, "a complete SSE JSON-RPC response must be present");
    return JSON.parse(data.slice(6));
  }
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cors-receiving", version: "1" },
  } });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("access-control-allow-origin"), "*");
  assert.equal(init.headers.get("mcp-session-id"), null);
  const negotiated = (await readRpc(init)).result.protocolVersion;
  assert.equal(negotiated, "2025-11-25");
  const requestedHeaders = ["content-type", "mcp-protocol-version"];
  const browserPreflight = await fetch(`${base}/mcp`, { method: "OPTIONS", headers: {
    origin, "access-control-request-method": "POST", "access-control-request-headers": requestedHeaders.join(","),
  } });
  assert.equal(browserPreflight.status, 204);
  const allowed = browserPreflight.headers.get("access-control-allow-headers").toLowerCase().split(/,\s*/);
  assert.deepEqual(allowed, requestedHeaders);
  assert.equal(browserPreflight.headers.get("access-control-allow-credentials"), null);
  const unrelated = await fetch(`${base}/extract`, { method: "OPTIONS", headers: {
    origin, "access-control-request-method": "GET",
    "access-control-request-headers": "payment-signature, payment-required, payment-response",
  } });
  assert.equal(unrelated.status, 204);
  assert.equal(unrelated.headers.get("access-control-allow-origin"), "*");
  assert.equal(unrelated.headers.get("access-control-allow-credentials"), null);
  assert.equal(unrelated.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
  assert.equal(unrelated.headers.get("access-control-allow-headers"), PAID_PREFLIGHT_ALLOW_HEADERS);
  assert.equal(unrelated.headers.get("access-control-expose-headers"), GATEWAY_PAYMENT_EXPOSE_HEADERS.join(", "));
  const mcp = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": negotiated });
  assert.equal(mcp.headers.get("access-control-allow-origin"), "*");
  assert.equal(mcp.headers.get("access-control-allow-credentials"), null);
  assert.equal(mcp.status, 200);
  assert.ok((await readRpc(mcp)).result.tools.length > 0);
});
