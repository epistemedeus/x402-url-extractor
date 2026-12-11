import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_PUBLIC_BASE_URL,
  acceptsMarkdownPrefixJson,
  keylessTrialLlmsSection,
  markdownPrefixPointerHeaders,
  markdownPrefixUsageDocument,
  parseMarkdownPrefixRequest,
  renderMarkdownPrefixPage,
} from "../keyless-trial.mjs";

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = "https://example.com";
const PACK = `${DEFAULT_PUBLIC_BASE_URL}/credits/pack-100`;
const PAID = `${DEFAULT_PUBLIC_BASE_URL}/read`;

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
    res.end(JSON.stringify({ error: "facilitator must not receive a markdown prefix request" }));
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

async function startMerchant({ dataDir, facilitatorUrl, limit }) {
  const preloadPath = path.join(dataDir, "markdown-prefix-fetch-hook.mjs");
  await writeFile(preloadPath, `
import { appendFileSync } from "node:fs";
globalThis.__SAMEDAYDESK_EXTRACT_FETCH__ = async (input) => {
  const href = String(input?.url || input || "");
  appendFileSync(process.env.MARKDOWN_FETCH_LOG, href + "\\n");
  if (href.includes("agent_ref")) throw new Error("leaked agent_ref: " + href);
  if (!href.startsWith("https://example.com")) throw new Error("ssrf or unexpected fetch: " + href);
  const bytes = new TextEncoder().encode("<html><head><title>Example Domain</title></head><body><h1>Example Domain</h1><p>Example body</p></body></html>");
  let delivered = false;
  return {
    status: 200,
    url: href,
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
      MPP_SECRET_KEY: "markdown-prefix-secret-markdown-prefix",
      PUBLIC_URL: DEFAULT_PUBLIC_BASE_URL,
      ENRICH_PRICE: "$0.05",
      FREE_TRIAL_DAILY_LIMIT: String(limit),
      CREDIT_TOKEN_SECRET: "markdown-prefix-credit-secret",
      MARKDOWN_FETCH_LOG: path.join(dataDir, "fetches.log"),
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

function assertPlain(text, label) {
  assert.equal(text.includes("\u2014"), false, `${label} has an em dash`);
  assert.equal(text.includes("\u2013"), false, `${label} has an en dash`);
}

test("the /md prefix decodes a pasted URL and leaves other paths alone", () => {
  assert.deepEqual(parseMarkdownPrefixRequest("/md/https://example.com"), {
    kind: "target",
    url: "https://example.com",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/example.com"), {
    kind: "target",
    url: "https://example.com",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/example.com/docs/page?q=1"), {
    kind: "target",
    url: "https://example.com/docs/page?q=1",
  });
  assert.deepEqual(parseMarkdownPrefixRequest(`/md/${encodeURIComponent("https://example.com")}`), {
    kind: "target",
    url: "https://example.com",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/https:/example.com"), {
    kind: "target",
    url: "https://example.com",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/127.0.0.1"), {
    kind: "target",
    url: "https://127.0.0.1",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/169.254.169.254/latest/meta-data"), {
    kind: "target",
    url: "https://169.254.169.254/latest/meta-data",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md"), { kind: "usage" });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/"), { kind: "usage" });
  assert.deepEqual(parseMarkdownPrefixRequest("/md?help=1"), { kind: "usage" });
  assert.equal(parseMarkdownPrefixRequest("/markdown").kind, "unrelated");
  assert.equal(parseMarkdownPrefixRequest("/mcp/compact").kind, "unrelated");
  assert.equal(parseMarkdownPrefixRequest("/md/file:///etc/passwd").kind, "invalid");
  assert.equal(parseMarkdownPrefixRequest("/md/javascript:alert(1)").kind, "invalid");
  assert.equal(parseMarkdownPrefixRequest(`/md/${"a".repeat(3000)}`).kind, "invalid");
  assert.deepEqual(parseMarkdownPrefixRequest("/md/https://example.com?agent_ref=partner1"), {
    kind: "target",
    url: "https://example.com",
    agentRef: "partner1",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/https://example.com?x=1&agent_ref=Partner_1&ref=keep"), {
    kind: "target",
    url: "https://example.com?x=1&ref=keep",
    agentRef: "Partner_1",
  });
  assert.deepEqual(parseMarkdownPrefixRequest(`/md/${encodeURIComponent("https://example.com?q=1&agent_ref=partner1")}`), {
    kind: "target",
    url: "https://example.com?q=1",
    agentRef: "partner1",
  });
  assert.deepEqual(parseMarkdownPrefixRequest("/md/https://example.com?agent_ref=one_partner&agent_ref=two_partner"), {
    kind: "target",
    url: "https://example.com",
  });
  assert.equal(parseMarkdownPrefixRequest("/md/https://example.com?ref=affiliate").url, "https://example.com?ref=affiliate");
  assert.equal(parseMarkdownPrefixRequest("/md/https://example.com?ref=affiliate").agentRef, undefined);
  assert.equal(acceptsMarkdownPrefixJson(undefined), false);
  assert.equal(acceptsMarkdownPrefixJson("text/markdown"), false);
  assert.equal(acceptsMarkdownPrefixJson("*/*"), false);
  assert.equal(acceptsMarkdownPrefixJson("application/json"), true);
  assert.equal(acceptsMarkdownPrefixJson("application/json;q=0"), false);
  assert.equal(acceptsMarkdownPrefixJson("text/plain, application/json"), true);
  const page = renderMarkdownPrefixPage({
    title: "Example Domain",
    source: "https://example.com/",
    markdown: "# Example Domain\n",
  });
  assert.equal(page, "Title: Example Domain\nSource: https://example.com/\n\n# Example Domain\n");
  assertPlain(page, "markdown page");
  const usage = markdownPrefixUsageDocument({ origin: DEFAULT_PUBLIC_BASE_URL, limit: 5 });
  assertPlain(usage, "usage markdown");
  assert.match(usage, /https:\/\/agents\.samedaydesk\.com\/md\/https:\/\/example.com/);
  const headers = markdownPrefixPointerHeaders(DEFAULT_PUBLIC_BASE_URL, 5);
  assert.equal(headers["X-Paid-Endpoint"], PAID);
  assert.equal(headers["X-Credit-Pack"], PACK);
  assert.equal(headers["X-Try-Limit"], "5");
  const section = keylessTrialLlmsSection({ origin: DEFAULT_PUBLIC_BASE_URL, limit: 5 });
  assert.match(section, /https:\/\/agents\.samedaydesk\.com\/md\/<url>/);
  assertPlain(section, "llms keyless section");
});

test("GET /md reuses the keyless reader and leaves paid 402 routes intact", { timeout: 60_000 }, async (t) => {
  const limit = 3;
  const dataDir = await mkdtemp(path.join(tmpdir(), "markdown-prefix-"));
  const facilitator = await startFakeFacilitator();
  let merchant;
  t.after(async () => {
    merchant?.child.kill("SIGTERM");
    await facilitator.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  merchant = await startMerchant({ dataDir, facilitatorUrl: facilitator.url, limit });

  const bare = await fetch(`${merchant.base}/md/`);
  const bareText = await bare.text();
  assert.equal(bare.status, 200);
  assert.match(bare.headers.get("content-type"), /^text\/markdown;\s*charset=utf-8$/i);
  assert.match(bareText, /curl -sS https:\/\/agents\.samedaydesk\.com\/md\/https:\/\/example.com/);
  assert.equal(bare.headers.get("x-paid-endpoint"), PAID);
  assert.equal(bare.headers.get("x-credit-pack"), PACK);
  assert.equal(bare.headers.get("x-try-limit"), String(limit));
  assert.equal(bare.headers.get("x-free-calls-remaining"), null);
  assert.equal(bare.headers.get("payment-required"), null);
  assertPlain(bareText, "bare /md/");
  const bareHead = await fetch(`${merchant.base}/md`, { method: "HEAD" });
  assert.equal(bareHead.status, 200);
  assert.equal(bareHead.headers.get("x-try-limit"), String(limit));
  assert.equal(bareHead.headers.get("payment-required"), null);

  for (const target of [
    "127.0.0.1",
    "169.254.169.254",
    "http://127.0.0.1/secret",
    "http://169.254.169.254/latest/meta-data",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
  ]) {
    const refused = await fetch(`${merchant.base}/md/${target}`);
    const body = await refused.json();
    assert.equal(refused.status, 400, `${target} ${refused.status} ${JSON.stringify(body)}`);
    assert.equal(body.charged, false);
    assert.equal(body.ok, false);
    assert.equal(refused.headers.get("payment-required"), null);
    assert.equal(refused.headers.get("x-free-calls-remaining"), null);
    assert.equal(refused.headers.get("x-paid-endpoint"), PAID);
  }

  const markdown = await fetch(`${merchant.base}/md/https://example.com?x=1&agent_ref=Partner_1&ref=keep`);
  const markdownText = await markdown.text();
  assert.equal(markdown.status, 200, markdownText);
  assert.match(markdown.headers.get("content-type"), /^text\/markdown;\s*charset=utf-8$/i);
  assert.match(markdownText, /^Title: Example Domain\nSource: https:\/\/example\.com\/?\?x=1&ref=keep\n\n/);
  assert.equal(markdownText.includes("agent_ref"), false);
  assert.match(markdownText, /Example body/);
  assert.equal(markdownText.trim().startsWith("{"), false);
  assert.equal(markdown.headers.get("payment-required"), null);
  assert.equal(markdown.headers.get("x-paid-endpoint"), PAID);
  assert.equal(markdown.headers.get("x-credit-pack"), PACK);
  assert.equal(markdown.headers.get("x-try-limit"), String(limit));
  assert.equal(markdown.headers.get("x-free-calls-limit"), String(limit));
  assert.equal(markdown.headers.get("x-free-calls-remaining"), String(limit - 1));
  assert.equal(markdown.headers.get("x-upgrade-pack"), PACK);
  assert.equal(markdown.headers.get("x-agent-ref-accepted"), "partner_1");
  assert.equal(markdown.headers.get("x-agent-referral-program"), "https://agents.samedaydesk.com/.well-known/agent-referral.json");
  const fetched = await readFile(path.join(dataDir, "fetches.log"), "utf8");
  assert.equal(fetched.includes("agent_ref"), false);
  assert.match(fetched, /[?&]x=1&ref=keep(?:&|\s|$)/);
  assertPlain(markdownText, "page markdown");

  const json = await fetch(`${merchant.base}/md/example.com`, {
    headers: { accept: "application/json" },
  });
  const jsonBody = await json.json();
  assert.equal(json.status, 200, JSON.stringify(jsonBody));
  assert.match(json.headers.get("content-type"), /^application\/json\b/);
  assert.equal(jsonBody.ok, true);
  assert.equal(jsonBody.title, "Example Domain");
  assert.match(jsonBody.markdown, /Example body/);
  assert.match(jsonBody.requestedUrl, /^https:\/\/example\.com\/?$/);
  assert.equal(json.headers.get("payment-required"), null);
  assert.equal(json.headers.get("x-free-calls-remaining"), String(limit - 2));
  assert.equal(json.headers.get("x-paid-endpoint"), PAID);

  const trial = await fetch(`${merchant.base}/try/read?url=${encodeURIComponent(PAGE)}`);
  const trialBody = await trial.json();
  assert.equal(trial.status, 200, JSON.stringify(trialBody));
  assert.equal(trialBody.title, "Example Domain");
  assert.equal(trial.headers.get("payment-required"), null);
  assert.equal(trial.headers.get("x-free-calls-remaining"), "0");
  assert.equal(trial.headers.get("x-try-limit"), null);

  const exhausted = await fetch(`${merchant.base}/md/https://example.com`);
  const exhaustedBody = await exhausted.json();
  assert.equal(exhausted.status, 402);
  assert.equal(exhausted.headers.get("payment-required"), null);
  assert.equal(exhaustedBody.error, "free_trial_exhausted");
  assert.equal(exhaustedBody.charged, false);
  const exhaustedTrial = await fetch(`${merchant.base}/try/read?url=${encodeURIComponent(PAGE)}`);
  assert.equal(exhaustedTrial.status, 402);
  assert.equal((await exhaustedTrial.json()).error, "free_trial_exhausted");
  assert.equal(exhaustedTrial.headers.get("payment-required"), null);
  const duringTrial = await fetch(`${merchant.base}/metrics/public`).then((response) => response.json());
  assert.equal(duringTrial.totals.paid_402_challenges, 0);
  assert.equal(duringTrial.totals.md_free_requests, 2);
  assert.equal(duringTrial.totals.attributed_requests >= 1, true);

  for (const route of [
    `/read?url=${encodeURIComponent(PAGE)}`,
    `/extract?url=${encodeURIComponent(PAGE)}`,
    "/enrich?domain=example.com",
  ]) {
    const response = await fetch(`${merchant.base}${route}`);
    const header = response.headers.get("payment-required");
    assert.equal(response.status, 402, route);
    assert.ok(header, `${route} omitted PAYMENT-REQUIRED`);
    const bytes = Buffer.byteLength(header, "latin1");
    assert.ok(bytes > 1000 && bytes <= 6500, `${route} PAYMENT-REQUIRED is ${bytes} bytes`);
    assert.equal(response.headers.get("x-try-limit"), null);
    assert.equal(response.headers.get("x-free-calls-remaining"), null);
    await response.body?.cancel?.();
  }

  const posted = await fetch(`${merchant.base}/md/https://example.com`, { method: "POST" });
  assert.equal(posted.status, 404);
  assert.deepEqual(await posted.json(), { error: "not_found", next: "/.well-known/x402", charged: false });
  assert.equal(posted.headers.get("payment-required"), null);
  const unknown = await fetch(`${merchant.base}/unlisted-agent-action`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "not_found", next: "/.well-known/x402", charged: false });

  const [openapi, llms, readme] = await Promise.all([
    fetch(`${merchant.base}/openapi.json`).then((response) => response.json()),
    fetch(`${merchant.base}/llms.txt`).then((response) => response.text()),
    readFile(path.join(cwd, "README.md"), "utf8"),
  ]);
  assert.equal(openapi.paths["/md"], undefined);
  assert.equal(openapi.paths["/try/read"].get["x-payment-info"], undefined);
  assert.equal(openapi.paths["/try/extract"].get["x-payment-info"], undefined);
  assert.ok(openapi.paths["/read"].get["x-payment-info"]);
  assert.ok(openapi.paths["/extract"].get["x-payment-info"]);
  assert.ok(openapi.paths["/enrich"].get["x-payment-info"]);
  assert.match(llms, /https:\/\/agents\.samedaydesk\.com\/md\/<url>/);
  assert.match(readme, /https:\/\/agents\.samedaydesk\.com\/md\/<url>/);
  assertPlain(llms.slice(llms.indexOf("## Keyless trial"), llms.indexOf("## How to pay")), "served llms keyless section");
});
