import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { summarizeQuoteHeaders, receiveHeaderBlock } from "./test/http1-header-block.mjs";
import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const host = "agents.samedaydesk.com";
const intent = "X-SameDayDesk-Owner-Payment";
const ownerToken = "synthetic-owner-admission-marker-for-loopback";
const probeHeaders = {
  host, "x-forwarded-proto": "https", origin: "https://fixture.example",
  "user-agent": "SameDayDesk-Pilot-QA/1.0", "x-pilot-qa": "1",
};
const validOwner = { "x-samedaydesk-internal": ownerToken };
const routes = [
  ["/commerce/payment-offer-preflight?url=https%3A%2F%2Ffixture.example%2Ftarget", "5000", "paymentOfferPreflight"],
  ["/work/opportunity-preflight?rewardUsd=10&hours=0.25&hourlyCostUsd=4", "50000"],
  [`/chain/solana-transaction-receipt?signature=${"5".repeat(88)}`, "2000", "solanaTransactionReceipt"],
];
let child, base, dataDir;

before(async (t) => {
  dataDir = await mkdtemp(join(tmpdir(), "owner-paid-intent-"));
  const facilitator = await unsignedFacilitator(t);
  child = fork("server.js", [], {
    cwd, execArgv: ["--import", "./test/fixtures/internal-owner-paid-intent-preload.mjs"],
    env: {
      ...facilitator,
      PORT: "0",
      PUBLIC_URL: `https://${host}`,
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      COMMERCE_INTERNAL_TOKEN: ownerToken,
      MPP_SECRET_KEY: "synthetic-owner-intent-mpp-challenge-fixture",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let diagnostics = "";
  for (const channel of [child.stdout, child.stderr]) {
    channel.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  }
  const timer = AbortSignal.timeout(15000);
  const [message] = await Promise.race([
    once(child, "message", { signal: timer }),
    once(child, "exit", { signal: timer }).then(([code]) => {
      throw new Error(`Gateway fixture exited ${code}: ${diagnostics}`);
    }),
  ]);
  assert.ok(Number.isInteger(message.fixturePort));
  base = `http://127.0.0.1:${message.fixturePort}`;
});

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function get(route, headers = {}) {
  return new Promise((resolve, reject) => {
    request(base + route, { headers: { ...probeHeaders, ...headers } }, async response => {
      try {
        const chunks = await Array.fromAsync(response);
        resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) { reject(error); }
    }).on("error", reject).end();
  });
}

async function assertFree(route, fixture) {
  const response = await get(route, validOwner);
  assert.equal(response.status, 200, route);
  assert.equal(response.body.delivery.upstreamAuthenticated, true);
  if (fixture) assert.equal(response.body.fixture, fixture);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-robots-tag"], "noindex, nofollow");
  assert.equal(response.headers["payment-required"], undefined);
}

async function assertQuote(route, amount, headers = {}) {
  const response = await get(route, headers);
  assert.equal(response.status, 402, route);
  assert.equal(response.body.delivery, undefined);
  assert.match(response.headers["www-authenticate"], /^Payment /);
  assert.equal(response.headers["access-control-allow-origin"], "*");
  const quote = decodePaymentRequiredHeader(response.headers["payment-required"]);
  assert.equal(quote.resource.url, `https://${host}${route}`);
  assert.equal(quote.accepts[0].amount, amount);
  assert.equal(quote.accepts[0].network, "eip155:8453");
  return quote.accepts;
}

test("registered owner gateway keeps free internal delivery without paid intent", async () => {
  for (const [route, , fixture] of routes) await assertFree(route, fixture);
});

test("registered owner intent reaches the same ordinary quote across all three routes", async () => {
  for (const [route, amount] of routes) {
    const external = await assertQuote(route, amount);
    const internal = await assertQuote(route, amount, { ...validOwner, [intent]: "required" });
    assert.deepEqual(internal, external);

    const raw = await receiveHeaderBlock(base, route, host, { ...validOwner, [intent]: "required", "x-pilot-qa": "1" });
    const summary = summarizeQuoteHeaders(raw);
    assert.equal(summary.status, 402);
    assert.ok(summary.headerBlockBytes < 6500);
  }
});

test("registered route preserves the external paywall for missing or wrong internal auth", async () => {
  for (const [route, amount] of routes) {
    await assertQuote(route, amount, { [intent]: "required" });
    await assertQuote(route, amount, { "x-samedaydesk-internal": "wrong-fixture-marker", [intent]: "required" });
    await assertQuote(route, amount, { "x-samedaydesk-internal": "wrong-fixture-marker" });
    await assertQuote(route, amount, { [intent]: "unrecognized" });
  }
});

test("registered internal delivery refuses ambiguous intent and recovers with a corrected request", async () => {
  for (const [route, amount, fixture] of routes) {
    for (const headers of [
      { [intent]: "" }, { [intent]: "Required" }, { [intent]: "optional" },
      { [intent]: "required, required" }, { [intent]: ["required", "required"] },
      { [intent]: "required", [intent.toLowerCase()]: "unknown" },
    ]) {
      const response = await get(route, { ...validOwner, ...headers });
      assert.equal(response.status, 400, route);
      assert.deepEqual(response.body, { ok: false, code: "invalid_owner_payment_intent", charged: false });
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-robots-tag"], "noindex, nofollow");
      assert.equal(response.headers["payment-required"], undefined);
      assert.equal(response.headers["payment-response"], undefined);
    }
    await assertFree(route, fixture);
    await assertQuote(route, amount, { ...validOwner, [intent]: "required" });
  }
});
