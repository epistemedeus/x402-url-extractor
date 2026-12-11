import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";

import { usdcTermsForNetwork } from "../x402-payment-terms.mjs";
import { createReferralTelemetry, extractAgentRef, sanitizeAgentRef } from "./referral-telemetry.mjs";

const ASSET = usdcTermsForNetwork("eip155:8453").asset;
const WALLET = "0xAbCdEF0123456789AbCdEF0123456789AbCdEF01";
const here = path.dirname(fileURLToPath(import.meta.url));

function receipt(reference, amount = "50000") {
  return Buffer.from(JSON.stringify({
    status: "success",
    reference,
    network: "eip155:8453",
    settlement: { amount, currency: ASSET },
  })).toString("base64url");
}

function context(transaction, resourceUrl, { asset = ASSET, amount = "50000", network = "eip155:8453" } = {}) {
  return {
    result: { success: true, transaction, network, amount, payer: `0x${"2".repeat(40)}` },
    requirements: { asset, amount, network },
    paymentPayload: { resource: { url: resourceUrl } },
  };
}

async function listen(app) {
  const server = await new Promise((resolve, reject) => {
    const handle = app.listen(0, "127.0.0.1", () => resolve(handle));
    handle.once("error", reject);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function start(configure) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "agent-ref-"));
  const telemetry = createReferralTelemetry({ dataDir, priceFor: () => "50000" });
  const app = express();
  telemetry.mount(app);
  configure(app);
  return listen(app).then((server) => ({ ...server, dataDir }));
}

describe("agent referral telemetry", { concurrency: 1 }, () => {
  test("accepts wallets and slugs and ignores everything else", () => {
    assert.equal(sanitizeAgentRef(WALLET), WALLET.toLowerCase());
    assert.equal(sanitizeAgentRef("Partner_1"), "partner_1");
    assert.equal(sanitizeAgentRef("abc"), "abc");
    assert.equal(sanitizeAgentRef(`a${"b".repeat(38)}c`), `a${"b".repeat(38)}c`);
    for (const value of ["ab", "a", `a${"b".repeat(39)}c`, "has space", "bad@name", "../etc", "", null, 1]) {
      assert.equal(sanitizeAgentRef(value), null, String(value));
    }
    assert.equal(extractAgentRef({
      headers: { "x-agent-ref": "Header_One" },
      query: { agent_ref: "query_name", ref: "bare_name" },
      originalUrl: "/read?agent_ref=query_name&ref=bare_name",
    }), "header_one");
    assert.equal(extractAgentRef({
      headers: { "x-agent-ref": "no" },
      query: { agent_ref: "query_name" },
      originalUrl: "/read?agent_ref=query_name",
    }), "query_name");
    assert.equal(extractAgentRef({
      headers: {},
      query: { ref: "bare_name", agent_ref: ["one_name", "two_name"] },
      originalUrl: "/read?ref=bare_name",
    }), null);
    assert.equal(extractAgentRef({
      headers: {},
      query: {},
      originalUrl: `/md/${encodeURIComponent("https://example.com?agent_ref=partner1")}`,
    }), "partner1");
  });

  test("serves health, terms, and aggregate metrics", async () => {
    const app = await start((route) => {
      route.get("/read", (_req, res) => {
        res.set("payment-required", "quote");
        res.status(402).end();
      });
      route.get(/^\/md\//, (_req, res) => res.status(402).json({ error: "free_trial_exhausted", charged: false }));
      route.post("/mcp", (_req, res) => res.status(204).end());
      route.get("/mcp", (_req, res) => res.status(200).json({ ok: true }));
    });
    try {
      const health = await fetch(`${app.base}/health`);
      const healthBody = await health.json();
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("cache-control"), "no-store");
      assert.equal(healthBody.status, "ok");
      assert.equal(healthBody.service, "samedaydesk-x402-gateway");
      assert.equal(Number.isInteger(healthBody.uptime_seconds), true);
      assert.equal(Number.isNaN(Date.parse(healthBody.started_at)), false);
      const head = await fetch(`${app.base}/health`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");

      const program = await fetch(`${app.base}/.well-known/agent-referral.json`);
      const terms = await program.json();
      assert.equal(program.status, 200);
      assert.equal(program.headers.get("cache-control"), "public, max-age=300");
      assert.equal(JSON.stringify(terms).includes("\u2014"), false);
      assert.equal(terms.partner_terms.gateway_paid_volume_share_bps, 1000);
      assert.equal(terms.partner_terms.reward_type, "off_chain_pack_credits");
      assert.equal(terms.partner_terms.on_chain_split, false);
      assert.equal(terms.partner_terms.gas_fees_usdc, 0);
      assert.equal(terms.how_to_attribute.query.includes("agent_ref="), true);
      assert.equal(terms.how_to_attribute.query.includes("?ref="), false);

      const ignored = await fetch(`${app.base}/read?agent_ref=no&ref=bare_name`);
      assert.equal(ignored.status, 402);
      assert.equal(ignored.headers.get("x-agent-ref-accepted"), null);
      assert.equal(ignored.headers.get("x-agent-referral-program"), "https://agents.samedaydesk.com/.well-known/agent-referral.json");
      const trial = await fetch(`${app.base}/md/example.com`);
      assert.equal(trial.status, 402);
      const catalog = await fetch(`${app.base}/mcp`);
      assert.equal(catalog.headers.get("x-agent-referral-program"), "https://agents.samedaydesk.com/.well-known/agent-referral.json");
      await fetch(`${app.base}/mcp`, { method: "POST" });
      const counted = await fetch(`${app.base}/read?agent_ref=Partner_1`, { headers: { "x-agent-ref": WALLET } });
      assert.equal(counted.headers.get("x-agent-ref-accepted"), WALLET.toLowerCase());

      const metrics = await fetch(`${app.base}/metrics/public`);
      const body = await metrics.json();
      assert.equal(metrics.headers.get("cache-control"), "no-store");
      assert.equal(body.totals.paid_402_challenges, 2);
      assert.equal(body.totals.md_free_requests, 0);
      assert.equal(body.totals.mcp_full_requests, 1);
      assert.equal(body.totals.attributed_requests, 1);
      assert.equal(body.by_route["/mcp"], 1);
      assert.equal(body.top_referrers[0].ref, `${WALLET.toLowerCase().slice(0, 6)}...${WALLET.toLowerCase().slice(-4)}`);
      assert.equal(JSON.stringify(body).includes(WALLET.toLowerCase()), false);
      assert.equal(JSON.stringify(body).includes("http"), false);
    } finally {
      await app.close();
    }
  });

  test("credits one tenth of a matching settlement and keeps the ledger private", async () => {
    const tx = (n) => `0x${n.toString(16).padStart(64, "0")}`;
    const app = await start((route) => {
      route.post("/read", express.json({ limit: "20kb" }), (req, res) => {
        req.agentReferral.observeSettlement(req.body);
        res.status(204).end();
      });
      route.get("/read", (req, res) => {
        if (req.get("x-payment-replay") === "hit") {
          res.set("x-payment-replay", "hit");
          res.set("payment-receipt", receipt(tx(10), "50000"));
        } else if (req.query.settle === "1") {
          res.set("payment-receipt", receipt(tx(9), "50000"));
        }
        res.status(200).end();
      });
    });
    try {
      const mismatch = await fetch(`${app.base}/read?agent_ref=partner_one`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(context(tx(1), "https://agents.samedaydesk.com/extract?agent_ref=partner_one")),
      });
      assert.equal(mismatch.status, 204);
      const headerCredit = await fetch(`${app.base}/read?agent_ref=other_name`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-ref": "Header_One" },
        body: JSON.stringify(context(tx(2), "https://agents.samedaydesk.com/read")),
      });
      assert.equal(headerCredit.status, 204);
      await fetch(`${app.base}/read?agent_ref=partner_one`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(context(tx(3), "https://agents.samedaydesk.com/read?agent_ref=partner_one", { asset: `0x${"1".repeat(40)}` })),
      });
      await fetch(`${app.base}/read?agent_ref=partner_one`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(context(tx(4), "https://agents.samedaydesk.com/read")),
      });
      await fetch(`${app.base}/read?agent_ref=partner_one&settle=1`);
      await fetch(`${app.base}/read?agent_ref=partner_one&settle=1`, { headers: { "x-payment-replay": "hit" } });

      const body = await fetch(`${app.base}/metrics/public`).then((response) => response.json());
      assert.equal(body.totals.paid_settlements, 4);
      assert.equal(body.totals.attributed_settlements, 3);
      const header = body.top_referrers.find((row) => row.ref === "header_one");
      const partner = body.top_referrers.find((row) => row.ref === "partner_one");
      assert.equal(header.settlements, 1);
      assert.equal(partner.settlements, 2);
      const files = readdirSync(path.join(app.dataDir, "agent-referrals")).sort();
      assert.deepEqual(files, [`${tx(2)}.json`, `${tx(4)}.json`, `${tx(9)}.json`]);
      const credited = JSON.parse(readFileSync(path.join(app.dataDir, "agent-referrals", files[0]), "utf8"));
      assert.equal(credited.pack_credit_usdc_atomic, "5000");
      assert.equal(credited.settled_usdc_atomic, "50000");
      assert.equal(credited.ref, "header_one");
      assert.equal(JSON.stringify(body).includes("0x" + "1".repeat(40)), false);
    } finally {
      await app.close();
    }
  });

  test("keeps probes, hops, and overflow out of the public counters", async () => {
    const previous = process.env.COMMERCE_INTERNAL_TOKEN;
    process.env.COMMERCE_INTERNAL_TOKEN = "internal-test-token";
    let app;
    try {
      app = await start((route) => {
        route.get("/read", (_req, res) => res.status(204).end());
      });
      await fetch(`${app.base}/read?agent_ref=partner_one`, { headers: { "x-pilot-qa": "1" } });
      await fetch(`${app.base}/read?agent_ref=partner_one`, { headers: { "user-agent": "SameDayDesk-Monitor/1" } });
      await fetch(`${app.base}/read?agent_ref=partner_one`, { headers: { "x-samedaydesk-internal": "internal-test-token" } });
      const hop = await fetch(`${app.base}/read?agent_ref=partner_one`, { headers: { "x-samedaydesk-referral-hop": "1" } });
      assert.equal(hop.headers.get("x-agent-referral-program"), null);
      for (let i = 0; i <= 1000; i += 1) {
        const ref = `a${String(i).padStart(3, "0")}`;
        const response = await fetch(`${app.base}/read?agent_ref=${ref}`);
        assert.equal(response.status, 204);
      }
      const body = await fetch(`${app.base}/metrics/public`).then((response) => response.json());
      assert.equal(body.totals.unique_referrers, 1000);
      assert.equal(body.totals.attributed_requests, 1001);
      assert.equal(body.top_referrers.length, 10);
      assert.equal(body.top_referrers.every((row) => row.ref.startsWith("a")), true);
    } finally {
      if (previous === undefined) delete process.env.COMMERCE_INTERNAL_TOKEN;
      else process.env.COMMERCE_INTERNAL_TOKEN = previous;
      await app?.close();
    }
  });

  test("new referral text has no em dash", () => {
    for (const file of [
      "src/referral-telemetry.mjs",
      "src/referral-telemetry.test.mjs",
      "test/agent-referral.http.test.mjs",
      "keyless-trial.mjs",
    ]) {
      assert.equal(readFileSync(path.join(here, "..", file), "utf8").includes("\u2014"), false, file);
    }
  });
});
