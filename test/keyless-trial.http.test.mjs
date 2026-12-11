import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodePaymentRequiredHeader } from "@x402/core/http";

import { ENRICH_AMOUNT_ATOMIC, ENRICH_PRICE_USD, resolveCanonicalEnrichPrice } from "../bazaar-buyer-copy.mjs";
import {
  DEFAULT_FREE_TRIAL_DAILY_LIMIT,
  DEFAULT_PUBLIC_BASE_URL,
  createKeylessTrialQuota,
  keylessTrialExhaustedBody,
  parseFreeTrialDailyLimit,
  resolvePublicBaseUrl,
} from "../keyless-trial.mjs";

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "https://example.com/keyless";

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

async function startFakeFacilitator() {
  const server = createHttpServer((req, res) => {
    if (req.method === "GET" && req.url === "/supported") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        kinds: [{ network: "eip155:8453", scheme: "exact", x402Version: 2 }],
        extensions: [],
        signers: {},
      }));
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "facilitator must not receive a keyless trial request" }));
  });
  await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function startMerchant({ dataDir, facilitatorUrl, limit = DEFAULT_FREE_TRIAL_DAILY_LIMIT }) {
  const preloadPath = path.join(dataDir, "keyless-fetch-hook.mjs");
  await writeFile(preloadPath, `
globalThis.__SAMEDAYDESK_EXTRACT_FETCH__ = async (input) => {
  const href = String(input?.url || input || "");
  if (!href.startsWith("https://example.com/")) throw new Error("ssrf or unexpected fetch: " + href);
  const bytes = new TextEncoder().encode("<html><head><title>Keyless</title></head><body><p>hello trial</p></body></html>");
  let delivered = false;
  return {
    status: 200,
    url: ${JSON.stringify(PAGE)},
    headers: { get: (name) => name.toLowerCase() === "content-type" ? "text/html" : null },
    body: { getReader() { return { async read() { if (delivered) return { done: true }; delivered = true; return { done: false, value: bytes }; }, async cancel() {} }; } },
  };
};
`, "utf8");
  const port = await unusedPort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      FACILITATOR: "xpay",
      FACILITATOR_URL: facilitatorUrl,
      MPP_SECRET_KEY: "keyless-trial-secret-keyless-trial-32",
      PUBLIC_URL: DEFAULT_PUBLIC_BASE_URL,
      ENRICH_PRICE: "$0.05",
      FREE_TRIAL_DAILY_LIMIT: String(limit),
      CREDIT_TOKEN_SECRET: "keyless-trial-credit-secret",
      NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 25_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-40_000);
      if (!output.includes(`x402-merchant listening on :${port}`)) return;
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
  return { base: `http://127.0.0.1:${port}`, child };
}

test("legacy $0.05 enrich override is ignored and the public base defaults to agents.samedaydesk.com", () => {
  assert.equal(resolveCanonicalEnrichPrice(undefined), ENRICH_PRICE_USD);
  assert.equal(resolveCanonicalEnrichPrice("$0.05"), "$0.25");
  assert.equal(resolveCanonicalEnrichPrice("0.05"), "$0.25");
  assert.equal(resolveCanonicalEnrichPrice("$0.40"), "$0.40");
  assert.equal(parseFreeTrialDailyLimit(undefined), 5);
  assert.equal(parseFreeTrialDailyLimit("5"), 5);
  assert.throws(() => parseFreeTrialDailyLimit("0"), /FREE_TRIAL_DAILY_LIMIT/);
  assert.equal(resolvePublicBaseUrl({}), DEFAULT_PUBLIC_BASE_URL);
  assert.equal(resolvePublicBaseUrl({ PUBLIC_BASE_URL: "https://agents.samedaydesk.com/ignored" }), DEFAULT_PUBLIC_BASE_URL);
  assert.equal(new URL(DEFAULT_PUBLIC_BASE_URL).hostname, "agents.samedaydesk.com");
});

test("the in-memory quota evicts the previous UTC day", () => {
  let now = new Date("2026-12-11T23:59:00.000Z");
  const quota = createKeylessTrialQuota({ limit: 2, now: () => now });
  assert.equal(quota.take("203.0.113.8").remaining, 1);
  assert.equal(quota.take("203.0.113.9").remaining, 1);
  assert.equal(quota.take("203.0.113.8").allowed, true);
  assert.equal(quota.take("203.0.113.8").allowed, false);
  assert.equal(quota.size(), 2);
  now = new Date("2026-12-12T00:00:01.000Z");
  assert.equal(quota.size(), 0);
  const reset = quota.take("203.0.113.8");
  assert.equal(reset.allowed, true);
  assert.equal(reset.remaining, 1);
  assert.equal(reset.day, "2026-12-12");
});

test("keyless trial returns pages, then a $5 pack 402, and unpaid /read stays x402", { timeout: 60_000 }, async (t) => {
  const limit = 3;
  const dataDir = await mkdtemp(path.join(tmpdir(), "keyless-trial-"));
  const facilitator = await startFakeFacilitator();
  const merchant = await startMerchant({ dataDir, facilitatorUrl: facilitator.url, limit });
  t.after(async () => {
    merchant.child.kill("SIGTERM");
    await facilitator.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const ssrf = await fetch(`${merchant.base}/try/read?url=${encodeURIComponent("http://127.0.0.1/secret")}`);
  const ssrfBody = await ssrf.json();
  assert.equal(ssrf.status, 400);
  assert.equal(ssrfBody.charged, false);
  assert.equal(ssrf.headers.get("payment-required"), null);
  const fileUrl = await fetch(`${merchant.base}/try/read?url=${encodeURIComponent("file:///etc/passwd")}`);
  assert.equal(fileUrl.status, 400);
  assert.equal((await fileUrl.json()).charged, false);

  for (let index = 0; index < limit; index += 1) {
    const route = index === limit - 1 ? "/try/extract" : "/try/read";
    const response = await fetch(`${merchant.base}${route}?url=${encodeURIComponent(PAGE)}`);
    const body = await response.json();
    assert.equal(response.status, 200, `${route} ${response.status} ${JSON.stringify(body)}`);
    assert.equal(response.headers.get("payment-required"), null);
    assert.equal(response.headers.get("x-free-calls-limit"), String(limit));
    assert.equal(response.headers.get("x-free-calls-remaining"), String(limit - index - 1));
    assert.equal(response.headers.get("x-upgrade-pack"), `${DEFAULT_PUBLIC_BASE_URL}/credits/pack-100`);
    assert.equal(body.ok, true);
    assert.equal(String(response.headers.get("x-upgrade-pack")).includes("x402.samedaydesk.com"), false);
  }

  const exhausted = await fetch(`${merchant.base}/try/read?url=${encodeURIComponent(PAGE)}`);
  const upgrade = await exhausted.json();
  assert.equal(exhausted.status, 402);
  assert.equal(exhausted.headers.get("payment-required"), null);
  assert.equal(exhausted.headers.get("x-free-calls-remaining"), "0");
  assert.equal(upgrade.error, "free_trial_exhausted");
  assert.equal(upgrade.creditPack.price, "$5");
  assert.equal(upgrade.creditPack.calls, 100);
  assert.equal(upgrade.creditPack.path, "/credits/pack-100");
  assert.equal(upgrade.creditPack.url, `${DEFAULT_PUBLIC_BASE_URL}/credits/pack-100`);
  assert.equal(upgrade.creditPack.header, "X-Credit-Token");
  assert.deepEqual(upgrade.perCall.map((entry) => entry.path), ["/read", "/extract"]);
  assert.equal(upgrade.mcp.url, `${DEFAULT_PUBLIC_BASE_URL}/mcp`);
  assert.equal(upgrade.mcp.install.split("\n").length, 2);
  assert.match(upgrade.mcp.install, /claude mcp add --transport http samedaydesk https:\/\/agents\.samedaydesk\.com\/mcp/);
  assert.match(upgrade.mcp.install, /npx -y mcp-remote https:\/\/agents\.samedaydesk\.com\/mcp/);
  assert.deepEqual(upgrade, keylessTrialExhaustedBody(DEFAULT_PUBLIC_BASE_URL));

  for (const route of [
    `/read?url=${encodeURIComponent(PAGE)}`,
    `/extract?url=${encodeURIComponent(PAGE)}`,
    "/enrich?domain=example.com",
    "/credits/pack-100?sku=credits_pack_100",
  ]) {
    const response = await fetch(`${merchant.base}${route}`);
    const header = response.headers.get("payment-required");
    assert.equal(response.status, 402, route);
    assert.ok(header, `${route} omitted PAYMENT-REQUIRED`);
    const quote = decodePaymentRequiredHeader(header);
    assert.equal(quote.x402Version, 2);
    assert.equal(response.headers.get("x-free-calls-remaining"), null);
    if (route.startsWith("/enrich")) assert.equal(quote.accepts[0].amount, ENRICH_AMOUNT_ATOMIC);
  }

  const [openapi, llms] = await Promise.all([
    fetch(`${merchant.base}/openapi.json`).then((response) => response.json()),
    fetch(`${merchant.base}/llms.txt`).then((response) => response.text()),
  ]);
  assert.equal(openapi.paths["/try/read"].get.operationId, "tryReadPublicUrl");
  assert.equal(openapi.paths["/try/extract"].get.operationId, "tryExtractPublicUrl");
  assert.equal(openapi.paths["/try/read"].get["x-payment-info"], undefined);
  assert.ok(openapi.paths["/read"].get["x-payment-info"]);
  assert.ok(openapi.paths["/extract"].get["x-payment-info"]);
  assert.ok(openapi.paths["/enrich"].get["x-payment-info"]);
  assert.ok(openapi.paths["/credits/pack-100"].get["x-payment-info"]);
  assert.match(llms, /## Keyless trial/);
  assert.match(llms, /\/try\/read/);
  assert.match(llms, /\/try\/extract/);
  assert.match(llms, /\/credits\/pack-100/);
  assert.match(llms, /\$0\.05 USDC/);
  assert.match(llms, /\$0\.25 USDC/);
  assert.match(llms, /\$5 USDC/);
});
