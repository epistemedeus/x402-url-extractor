import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CREDIT_PACK_DESCRIPTION,
  ENRICH_BUYER_DESCRIPTION,
  EXTRACT_BUYER_DESCRIPTION,
  READ_HEADER_DESCRIPTION,
  READ_BUYER_DESCRIPTION,
  REVENUE_ROUTES,
} from "./bazaar-buyer-copy.mjs";
import { createCreditPackStore, resolveCreditTokenSecret } from "./credit-pack.mjs";

test("buyer copy leads with the search phrases and stays inside the header budget", () => {
  assert.match(READ_HEADER_DESCRIPTION, /^[\x20-\x7e]{140,170}$/);
  assert.equal(READ_HEADER_DESCRIPTION.startsWith(REVENUE_ROUTES[0].descriptionPrefix), true);
  assert.equal(READ_BUYER_DESCRIPTION.startsWith(REVENUE_ROUTES[0].descriptionPrefix), true);
  assert.equal(EXTRACT_BUYER_DESCRIPTION.startsWith(REVENUE_ROUTES[1].descriptionPrefix), true);
  assert.equal(ENRICH_BUYER_DESCRIPTION.startsWith(REVENUE_ROUTES[2].descriptionPrefix), true);
  assert.equal(CREDIT_PACK_DESCRIPTION.startsWith(REVENUE_ROUTES[3].descriptionPrefix), true);
  for (const route of REVENUE_ROUTES) {
    assert.ok(route.tags.length <= 5, route.route);
    assert.equal(new Set(route.tags).size, route.tags.length);
    assert.equal([...route.description, ...route.tags.join("")].some((char) => char === "\u2014" || char === "\u2013"), false);
  }
});

test("credit packs mint, redeem, exhaust, and fail closed", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "credit-pack-"));
  let clock = Date.parse("2026-12-11T00:00:00.000Z");
  const store = createCreditPackStore({
    secret: "unit-test-credit-secret",
    dataDir,
    now: () => clock,
    ttlMs: 90 * 24 * 60 * 60 * 1000,
  });
  const minted = store.mint();
  assert.equal(minted.remaining, 100);
  assert.deepEqual(minted.allowed_routes, ["/read", "/extract"]);
  assert.equal(minted.usage_header, "X-Credit-Token");
  assert.equal(minted.balance_url, "/credits/balance");
  assert.match(minted.credit_token, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(store.inspect(minted.credit_token).remaining, 100);

  const first = store.redeem(minted.credit_token, "/read");
  const second = store.redeem(minted.credit_token, "/extract");
  assert.equal(first.ok, true);
  assert.equal(first.remaining, 99);
  assert.equal(second.remaining, 98);
  assert.equal(store.redeem(minted.credit_token, "/enrich").ok, false);
  assert.equal(store.inspect(minted.credit_token).remaining, 98);

  const reloaded = createCreditPackStore({
    secret: "unit-test-credit-secret",
    dataDir,
    now: () => clock,
  });
  assert.equal(reloaded.inspect(minted.credit_token).remaining, 98);

  const parts = minted.credit_token.split(".");
  const forged = `${parts[0]}.${parts[1]}.${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
  assert.equal(store.inspect(forged), null);
  assert.equal(store.redeem(forged, "/read").ok, false);
  assert.equal(store.inspect(minted.credit_token).remaining, 98);

  const [version, payload, signature] = minted.credit_token.split(".");
  const flipped = Buffer.from(payload, "base64url").toString("utf8").replace("100", "999");
  const tampered = `${version}.${Buffer.from(flipped).toString("base64url")}.${signature}`;
  assert.equal(store.inspect(tampered), null);
  assert.equal(store.redeem(tampered, "/read").reason, "invalid");

  const stranger = createCreditPackStore({ secret: "unit-test-credit-secret" });
  assert.equal(stranger.inspect(minted.credit_token), null);

  clock = Date.parse(minted.expires_at);
  assert.equal(store.inspect(minted.credit_token), null);
  assert.equal(store.redeem(minted.credit_token, "/read").reason, "expired");
  clock = Date.parse("2026-12-11T00:00:00.000Z");

  while (store.inspect(minted.credit_token).remaining > 0) store.redeem(minted.credit_token, "/read");
  assert.equal(store.inspect(minted.credit_token).remaining, 0);
  const exhausted = store.redeem(minted.credit_token, "/extract");
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.reason, "exhausted");
  assert.equal(store.inspect(minted.credit_token).remaining, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("signing secret prefers CREDIT_TOKEN_SECRET, then PAYWALL_SECRET, and never a fixed production value", () => {
  assert.equal(resolveCreditTokenSecret({ CREDIT_TOKEN_SECRET: " credit ", PAYWALL_SECRET: "paywall" }).source, "CREDIT_TOKEN_SECRET");
  assert.equal(resolveCreditTokenSecret({ CREDIT_TOKEN_SECRET: " ", PAYWALL_SECRET: "paywall" }).source, "PAYWALL_SECRET");
  const ephemeral = resolveCreditTokenSecret({});
  assert.equal(ephemeral.source, "ephemeral");
  assert.notEqual(ephemeral.secret, resolveCreditTokenSecret({}).secret);
});
