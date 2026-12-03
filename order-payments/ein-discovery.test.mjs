import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import { extractDiscoveryInfo, validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";
import { Receipt } from "mppx";
import { Mppx, evm } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";
import { createCommerceTrust } from "../commerce-trust.mjs";
import { createBrowserAgentCorsMiddleware } from "../gateway-cors.mjs";
import { capPaymentQuoteEnvelope, PAYMENT_QUOTE_HTTP1_LIMIT } from "../payment-quote-envelope.mjs";
import { BASE_USDC } from "../settlement-proof.mjs";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "../test/http1-header-block.mjs";
import { mountOrderPayments } from "./http.mjs";
import { previewChain } from "./preview-chain.mjs";
import { projectRailChange } from "./site-state.mjs";

const canonicalOrigin = "https://agents.samedaydesk.com";
const template = "/order-payments/ein/:id";
const id = "00000000-0000-4000-8000-000000000042";
const otherId = "00000000-0000-4000-8000-000000000043";
const merchant = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const network = "eip155:8453";
const ownerToken = "fixture secret for Gateway-to-owner callback";
const secretKey = "fixture secret for resource-bound challenge";
const privateText = "private-fixture-owner@example.test";
const privateClaim = "fixture-private-handoff";
const account = privateKeyToAccount("0x" + "2".repeat(64)); // public valueless test account

async function mounted(t, { padding = 0, ownerAuthorized = true } = {}) {
  const created = Date.now() - 1000;
  const quote = (site, id, cents) => {
    const path = `/order-payments/${site}/${id}`;
    return {
      id, resource: canonicalOrigin + path, cents, version: createHash("sha256").update(String(cents)).digest("hex"),
      state: "waiting", created, expires: created + 240000,
      ownerEmail: privateText, humanHandoff: "https://ein.llc/review?claim=" + privateClaim,
    };
  };
  const einOnly = quote("ein", id, 14900);
  const formation = quote("ein", otherId, 39900); // 299 USD plus the exact 100 USD Wyoming fee
  const sds = quote("sds", id, 49900);
  const rows = new Map([["ein.llc", new Map([[id, einOnly], [otherId, formation]])],
    ["samedaydesk.com", new Map([[id, sds]])]]);
  const callbacks = [], verify = [], settle = [];
  const behavior = { refuse: false, lost: false };
  const chain = previewChain();
  const app = express();
  app.use(createBrowserAgentCorsMiddleware());
  app.use(capPaymentQuoteEnvelope);
  if (padding) app.use((_request, response, next) => {
    response.set("x-fixture-edge", "q".repeat(padding));
    next();
  });
  mountOrderPayments(app, {
    merchant, network, trust: createCommerceTrust({ privateKey: "0x" + "3".repeat(64), network }),
    env: { ORDER_PAYMENTS_EIN_TOKEN: ownerToken, ORDER_PAYMENTS_SDS_TOKEN: ownerToken, MPP_SECRET_KEY: secretKey },
    client: chain.publicClient,
    async fetchImpl(url, init) {
      assert.equal(url.protocol, "https:");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.deepEqual(init.headers, { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" });
      assert.equal(url.search, "");
      const match = /^\/api\/order-payments\/internal\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      assert.ok(match);
      const [, order, action] = match;
      const row = rows.get(url.hostname)?.get(order);
      callbacks.push({ host: url.hostname, action, order });
      if (!ownerAuthorized) return new Response(null, { status: 401 });
      if (!row) return new Response(null, { status: 404 });
      const result = projectRailChange(row, action, JSON.parse(init.body));
      if (result.patch) Object.assign(row, result.patch);
      return Response.json(Object.hasOwn(result, "value") ? result.value : row);
    },
    facilitator: {
      async verify(payload, terms) {
        verify.push({ payload, terms, armed: einOnly.state === "seen" });
        return { isValid: !behavior.refuse, invalidReason: "fixture_refused" };
      },
      async settle(payload, terms) {
        settle.push({ payload, terms });
        if (behavior.lost) throw Error("fixture lost provider response");
        return { success: true, network, transaction: chain.mine(payload.payload.authorization) };
      },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = (resource = einOnly.resource, init) => fetch(origin + new URL(resource).pathname + new URL(resource).search, init);
  return { origin, get, einOnly, formation, sds, callbacks, verify, settle, behavior, chain };
}

function assertPrivate(value) {
  for (const secret of [ownerToken, secretKey, privateText, privateClaim, "humanHandoff", "ownerEmail"]) {
    assert.ok(!JSON.stringify(value).includes(secret));
  }
}

async function sign(challenge, protocol) {
  const headers = new Headers(challenge.headers);
  headers.delete(protocol === "x402" ? "www-authenticate" : "payment-required");
  const client = Mppx.create({ methods: [evm({ account, networks: [8453], currencies: [evm.assets.base.USDC],
    maxAtomicAmount: "399000000" })], polyfill: false });
  const wire = await client.createCredential(new Response(null, { status: 402, headers }));
  return { [protocol === "x402" ? "payment-signature" : "authorization"]: wire };
}

function assertContract(bazaar) {
  assert.equal(validateDiscoveryExtension(bazaar).valid, true);
  assert.equal(validateDiscoveryExtensionSpec(bazaar).valid, true);
  assert.equal(bazaar.routeTemplate, template);
  assert.equal(bazaar.info.input.method, "GET");
  const path = bazaar.schema.properties.input.properties.pathParams;
  assert.deepEqual(path.required, ["id"]);
  assert.equal(path.additionalProperties, false);
  assert.ok(new RegExp(path.properties.id.pattern).test(id));
  assert.ok(!new RegExp(path.properties.id.pattern).test("bad-id"));
  assert.deepEqual(bazaar.schema.properties.output.properties.example.required,
    ["order", "version", "amount", "created", "expires", "network", "state"]);
  assert.ok(bazaar.schema.properties.output.properties.example.properties.receipt.properties.transaction);
}

test("mounted EIN GET publishes only an existing scoped quote at each exact Base USDC price", async t => {
  const f = await mounted(t);
  for (const [row, amount] of [[f.einOnly, "149000000"], [f.formation, "399000000"]]) {
    const challenge = await f.get(row.resource);
    assert.equal(challenge.status, 402);
    assert.equal(challenge.headers.get("cache-control"), "no-store");
    assert.equal(challenge.headers.get("x-robots-tag"), "noindex");
    assert.match(challenge.headers.get("www-authenticate"), /^Payment /);
    const required = decodePaymentRequiredHeader(challenge.headers.get("payment-required"));
    assert.deepEqual(required.resource, { url: row.resource });
    assert.equal(required.x402Version, 2);
    assert.equal(required.accepts.length, 1);
    const terms = required.accepts[0];
    assert.equal(terms.scheme, "exact");
    assert.equal(terms.network, network);
    assert.equal(terms.amount, amount);
    assert.equal(terms.asset.toLowerCase(), BASE_USDC.toLowerCase());
    assert.equal(terms.payTo.toLowerCase(), merchant.toLowerCase());
    assert.ok(required.extensions.mppx);
    assert.ok(required.extensions["offer-receipt"].info.offers.length);
    const body = await challenge.json();
    assert.deepEqual(required.extensions.bazaar.info.input.pathParams, { id: row.id });
    const bazaar = body.extensions?.bazaar ?? required.extensions.bazaar;
    assertContract(bazaar);
    assert.deepEqual(bazaar.info.input.pathParams, { id: row.id });
    const example = { order: row.id, version: row.version, amount, created: row.created, expires: row.expires,
      network, state: "waiting" };
    assert.deepEqual(bazaar.info.output.example, example);
    assert.deepEqual(Object.fromEntries(Object.keys(example).map(key => [key, body[key]])), example);
    assertPrivate({ required, body });
    const raw = await receiveHeaderBlock(f.origin, new URL(row.resource).pathname, "irrelevant.example.test");
    const summary = summarizeQuoteHeaders(raw);
    assert.equal(summary.status, 402);
    assert.ok(summary.headerBlockBytes < PAYMENT_QUOTE_HTTP1_LIMIT);
    t.diagnostic(`Mounted quote header block for ${row.cents} cents: ${summary.headerBlockBytes} bytes`);
    assert.equal(decodePaymentRequiredHeader(summary.value).resource.url, row.resource);
  }
  assert.equal(f.verify.length, 0);
  assert.equal(f.settle.length, 0);
});

test("the shared quote capper retains both challenges and keeps the full EIN contract in JSON", async t => {
  const f = await mounted(t, { padding: 850 });
  const challenge = await f.get();
  assert.equal(challenge.status, 402);
  assert.match(challenge.headers.get("www-authenticate"), /^Payment /);
  const required = decodePaymentRequiredHeader(challenge.headers.get("payment-required"));
  assert.equal(required.accepts[0].amount, "149000000");
  assert.equal(required.resource.url, f.einOnly.resource);
  assert.equal(required.extensions.bazaar.routeTemplate, template);
  assert.ok(required.extensions.mppx);
  assert.ok(required.extensions["offer-receipt"].info.offers.length);
  const body = await challenge.json();
  assertContract(body.extensions.bazaar);
  assert.equal(body.extensions.bazaar.info.output.example.amount, "149000000");
  assertPrivate({ required, body });
  const raw = await receiveHeaderBlock(f.origin, new URL(f.einOnly.resource).pathname);
  const summary = summarizeQuoteHeaders(raw);
  assert.ok(summary.headerBlockBytes < PAYMENT_QUOTE_HTTP1_LIMIT);
  t.diagnostic(`Mounted capped quote header block: ${summary.headerBlockBytes} bytes`);
});

test("unowned, malformed, expired and unrelated routes do not advertise EIN Bazaar", async t => {
  const f = await mounted(t);
  const invalid = `${canonicalOrigin}/order-payments/ein/`;
  for (const [resource, init] of [
    [invalid + "bad-id", {}], [f.einOnly.resource, { method: "HEAD" }],
    [f.einOnly.resource + "?claim=fixture", {}], [invalid + id.replace("0000", "%30000"), {}],
  ]) {
    const response = await f.get(resource, init);
    assert.equal(response.status, 404);
    assert.equal(response.headers.has("payment-required"), false);
  }
  const dual = await f.get(f.einOnly.resource, { headers: { authorization: "Payment invalid", "payment-signature": "invalid" } });
  assert.equal(dual.status, 400);
  assert.equal(f.callbacks.length, 0);
  const missing = await f.get(invalid + "00000000-0000-4000-8000-000000000044");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.has("payment-required"), false);
  const unrelated = decodePaymentRequiredHeader((await f.get(f.sds.resource)).headers.get("payment-required"));
  assert.equal(unrelated.extensions.bazaar, undefined);
  f.einOnly.created = Date.now() - 10000;
  f.einOnly.expires = f.einOnly.created + 1000;
  const expired = await f.get();
  assert.equal(expired.status, 410);
  assert.equal(expired.headers.has("payment-required"), false);
  assertPrivate(await expired.json());
  const denied = await mounted(t, { ownerAuthorized: false });
  const forbidden = await denied.get(denied.einOnly.resource, { headers: { authorization: "Bearer caller-value" } });
  assert.equal(forbidden.status, 503);
  assert.equal(forbidden.headers.has("payment-required"), false);
  assert.deepEqual(denied.callbacks.map(({ host, action }) => [host, action]), [["ein.llc", "load"]]);
  assertPrivate(await forbidden.json());
});

test("a declined or cross-order x402 credential does not submit a debit", async t => {
  const f = await mounted(t);
  const headers = await sign(await f.get(), "x402");
  const cross = await f.get(f.formation.resource, { headers });
  assert.equal(cross.status, 402);
  assert.equal(decodePaymentRequiredHeader(cross.headers.get("payment-required")).extensions.bazaar, undefined);
  assert.equal(f.formation.state, "waiting");
  assert.equal(f.verify.length, 0);
  f.behavior.refuse = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const refusal = await f.get(f.einOnly.resource, { headers });
    assert.equal(refusal.status, 202);
    assert.equal(refusal.headers.has("payment-response"), false);
    assert.equal((await refusal.json()).providerReason, "fixture_refused");
  }
  assert.equal(f.verify.length, 1);
  assert.equal(f.settle.length, 0);
});

test("x402 sends safe route metadata through the owner-armed facilitator and replays the finalized receipt once", async t => {
  const f = await mounted(t);
  f.behavior.lost = true;
  const headers = await sign(await f.get(), "x402");
  const signed = decodePaymentSignatureHeader(headers["payment-signature"]);
  for (let retry = 0; retry < 2; retry++) {
    const pending = await f.get(f.einOnly.resource, { headers });
    assert.equal(pending.status, 202);
    assert.equal(pending.headers.has("payment-response"), false);
    assert.equal((await pending.json()).state, "seen");
  }
  assert.equal(f.verify.length, 1);
  assert.equal(f.verify[0].armed, true);
  assert.equal(f.settle.length, 1);
  const { payload, terms } = f.settle[0];
  assert.deepEqual(f.verify[0].payload, payload);
  assert.equal(payload.resource.url, f.einOnly.resource);
  assert.deepEqual(terms, signed.accepted);
  assert.deepEqual(payload.accepted, signed.accepted);
  assert.deepEqual(payload.payload, signed.payload);
  const bazaar = payload.extensions.bazaar;
  assertContract(bazaar);
  assert.equal(bazaar.info.input.pathParams, undefined);
  assert.equal(bazaar.info.output.example, undefined);
  assert.ok(!JSON.stringify(bazaar).includes(f.einOnly.id));
  const discovered = extractDiscoveryInfo(payload, terms);
  assert.equal(discovered.resourceUrl, canonicalOrigin + template);
  assert.equal(discovered.method, "GET");
  assertPrivate({ bazaar, resource: payload.resource });
  const transaction = f.chain.mine(payload.payload.authorization);
  const requestStatus = f.einOnly.resource + "/requests/" + f.einOnly.attempt.requestKey;
  for (const response of [await f.get(requestStatus), await f.get(f.einOnly.resource, { headers })]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("payment-required"), false);
    const payment = decodePaymentResponseHeader(response.headers.get("payment-response"));
    assert.equal(payment.transaction, transaction);
    assert.ok(payment.extensions["offer-receipt"].info.receipt);
    const body = await response.json();
    assert.equal(body.order, f.einOnly.id);
    assert.equal(body.state, "paid");
    assert.equal(body.receipt.transaction, transaction);
    assert.equal(body.receipt.amount, "149000000");
    assert.equal(body.receipt.payer, account.address);
    assertPrivate(body);
  }
  assert.equal(f.settle.length, 1);
  assert.equal(f.callbacks.filter(({ action }) => action === "arm").length, 1);
});

test("MPP on the same mounted EIN quote still returns its finalized receipt", async t => {
  const f = await mounted(t);
  const headers = await sign(await f.get(f.formation.resource), "mpp");
  const paid = await f.get(f.formation.resource, { headers });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.has("payment-response"), false);
  const receipt = Receipt.fromResponse(paid);
  assert.equal(receipt.status, "success");
  const body = await paid.json();
  assert.equal(body.amount, "399000000");
  assert.equal(body.receipt.transaction, receipt.reference);
  assertPrivate(body);
  assert.equal(f.settle.length, 1);
  assert.equal(f.settle[0].payload.extensions, undefined);
});
