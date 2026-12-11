import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CREDIT_PACK_AMOUNT_ATOMIC, CREDIT_PACK_PATH } from "../bazaar-buyer-copy.mjs";

const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAYER = `0x${"2".repeat(40)}`;
const NETWORK = "eip155:8453";
const WALLET = "0xAbCdEF0123456789AbCdEF0123456789AbCdEF01";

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
  let settled = 0;
  const server = createHttpServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/supported") {
      return send(200, { kinds: [{ network: NETWORK, scheme: "exact", x402Version: 2 }], extensions: [], signers: {} });
    }
    if (req.method === "POST" && req.url === "/verify") return send(200, { isValid: true, payer: PAYER });
    if (req.method === "POST" && req.url === "/settle") {
      settled += 1;
      return send(200, {
        success: true,
        payer: PAYER,
        transaction: `0x${settled.toString(16).padStart(64, "a")}`,
        network: NETWORK,
      });
    }
    return send(404, { error: "unexpected_test_facilitator_request" });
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

async function startMerchant({ dataDir, facilitatorUrl }) {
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
      MPP_SECRET_KEY: "",
      PUBLIC_URL: "https://agents.samedaydesk.com",
      CREDIT_TOKEN_SECRET: "agent-referral-http-secret",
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
  return { base: `http://127.0.0.1:${port}`, child, output: () => output };
}

function paymentHeader(challenge) {
  const accepted = challenge.accepts.find((entry) => entry.network === NETWORK && entry.scheme === "exact");
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted,
    payload: {
      signature: `0x${"4".repeat(130)}`,
      authorization: {
        from: PAYER,
        to: accepted.payTo,
        value: accepted.amount,
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: `0x${randomBytes(32).toString("hex")}`,
      },
    },
    extensions: {
      "payment-identifier": {
        info: { required: challenge.extensions?.["payment-identifier"]?.info?.required === true, id: `ref_${randomBytes(8).toString("hex")}` },
      },
    },
  })).toString("base64");
}

test("a paid pack credits the accepted agent_ref and publishes only aggregates", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "agent-referral-http-"));
  const facilitator = await startFakeFacilitator();
  const merchant = await startMerchant({ dataDir, facilitatorUrl: facilitator.url });
  t.after(async () => {
    merchant.child.kill("SIGTERM");
    await facilitator.close();
    await new Promise((resolve) => {
      if (merchant.child.exitCode !== null || merchant.child.signalCode !== null) return resolve();
      const kill = setTimeout(() => merchant.child.kill("SIGKILL"), 2_000);
      merchant.child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
    });
    await rm(dataDir, { recursive: true, force: true });
  });

  const healthAgain = await fetch(`${merchant.base}/health`);
  const healthBody = await healthAgain.json();
  assert.equal(healthAgain.status, 200);
  assert.equal(healthBody.status, "ok");
  assert.equal(healthBody.service, "samedaydesk-x402-gateway");
  const head = await fetch(`${merchant.base}/health`, { method: "HEAD" });
  assert.equal(head.status, 200);

  const program = await fetch(`${merchant.base}/.well-known/agent-referral.json`);
  const terms = await program.json();
  assert.equal(program.headers.get("cache-control"), "public, max-age=300");
  assert.equal(terms.partner_terms.gateway_paid_volume_share_bps, 1000);
  assert.equal(terms.partner_terms.on_chain_split, false);
  assert.equal(terms.partner_terms.reward_type, "off_chain_pack_credits");

  const invalid = await fetch(`${merchant.base}${CREDIT_PACK_PATH}?agent_ref=no`);
  assert.equal(invalid.status, 402, merchant.output());
  assert.equal(invalid.headers.get("x-agent-ref-accepted"), null);
  await invalid.body?.cancel?.();
  const bare = await fetch(`${merchant.base}${CREDIT_PACK_PATH}?ref=bare_name`);
  assert.equal(bare.headers.get("x-agent-ref-accepted"), null);
  await bare.body?.cancel?.();

  const unpaid = await fetch(`${merchant.base}${CREDIT_PACK_PATH}?agent_ref=partner_one`);
  const quote = unpaid.headers.get("payment-required");
  assert.equal(unpaid.status, 402, merchant.output());
  assert.equal(unpaid.headers.get("x-agent-ref-accepted"), "partner_one");
  assert.ok(quote && Buffer.byteLength(quote, "latin1") <= 6500);
  const challenge = JSON.parse(Buffer.from(quote, "base64").toString("utf8"));
  assert.equal(String(challenge.resource?.url || "").includes("agent_ref=partner_one"), true, JSON.stringify(challenge.resource));
  await unpaid.body?.cancel?.();

  const paid = await fetch(`${merchant.base}${CREDIT_PACK_PATH}?agent_ref=partner_one`, {
    headers: { "payment-signature": paymentHeader(challenge) },
  });
  const voucher = await paid.json();
  assert.equal(paid.status, 200, `${JSON.stringify(voucher)}\n${merchant.output()}`);

  const wallet = await fetch(`${merchant.base}/enrich?domain=example.com&agent_ref=query_name`, {
    headers: { "x-agent-ref": WALLET },
  });
  assert.equal(wallet.status, 402, merchant.output());
  assert.equal(wallet.headers.get("x-agent-ref-accepted"), WALLET.toLowerCase());
  assert.ok(Buffer.byteLength(wallet.headers.get("payment-required") || "", "latin1") <= 6500);
  await wallet.body?.cancel?.();

  const metrics = await fetch(`${merchant.base}/metrics/public`).then((response) => response.json());
  assert.equal(metrics.totals.attributed_settlements, 1, `${JSON.stringify(metrics)}\n${merchant.output()}`);
  assert.equal(metrics.totals.paid_settlements, 1);
  assert.equal(metrics.totals.paid_402_challenges >= 3, true);
  const published = JSON.stringify(metrics);
  assert.equal(published.includes(WALLET.toLowerCase()), false);
  assert.equal(published.includes("partner_one"), true);
  assert.equal(published.includes(`${WALLET.toLowerCase().slice(0, 6)}...${WALLET.toLowerCase().slice(-4)}`), true);
  assert.equal(published.includes("http"), false);
  const files = await readdir(path.join(dataDir, "agent-referrals"));
  assert.equal(files.length, 1);
  const ledger = JSON.parse(await readFile(path.join(dataDir, "agent-referrals", files[0]), "utf8"));
  assert.equal(ledger.ref, "partner_one");
  assert.equal(ledger.route, CREDIT_PACK_PATH);
  assert.equal(ledger.settled_usdc_atomic, CREDIT_PACK_AMOUNT_ATOMIC);
  assert.equal(ledger.pack_credit_usdc_atomic, String(BigInt(CREDIT_PACK_AMOUNT_ATOMIC) / 10n));
});
