import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { receiveHeaderBlock, summarizeQuoteHeaders } from "../test/http1-header-block.mjs";
import { mountOrderPayments } from "./http.mjs";

test("EIN serves the unsigned quote and refuses unusable wallet credentials without another challenge", async (t) => {
  const id = "bc7541e4-f1e1-460c-abd1-882818521fa8";
  const path = "/order-payments/ein/" + id;
  const resource = "https://agents.samedaydesk.com" + path;
  const email = "fixture-owner@example.invalid";
  const quote = {
    id, resource, version: "ein-receiving-only", cents: 39900, state: "waiting",
    created: Date.now() - 60_000, expires: Date.now() + 300_000, startBlock: "100", email,
  };
  const app = express();
  let providerCalls = 0;
  const stopPay = async () => { providerCalls++; throw new Error("No provider in this test"); };
  app.use((_request, response, next) => {
    response.append("Link", ["</fixture-a>; rel=\"test-a\"", "</fixture-b>; rel=\"test-b\""]);
    next();
  });
  mountOrderPayments(app, {
    merchant: "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee",
    network: "eip155:8453",
    client: { async getChainId() { return 8453; } },
    facilitator: { verify: stopPay, settle: stopPay },
    env: { ORDER_PAYMENTS_EIN_TOKEN: "public-fixture-credential-scope-only", MPP_SECRET_KEY: "public test material for receiving only" },
    async fetchImpl(url) {
      assert.equal(url.href, "https://ein.llc/api/order-payments/internal/" + id + "/load");
      return Response.json(quote);
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;

  await t.test("repeated unsigned quotes carry the same public terms within the wire budget", async () => {
    const terms = [];
    for (let i = 0; i < 2; i++) {
      const block = await receiveHeaderBlock(origin, path);
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(block);
      assert.equal(Buffer.byteLength(decoded, "utf8"), block.length);
      assert.equal(decoded.match(/^Link:/gim)?.length, 2);
      const header = summarizeQuoteHeaders(block);
      assert.equal(header.status, 402);
      assert(header.headerBlockBytes < 8192);
      const body = Buffer.from(header.value, "base64").toString("utf8");
      assert(!decoded.includes(email) && !body.includes(email));
      const parsed = JSON.parse(body);
      assert.equal(parsed.resource.url, resource);
      assert.equal(parsed.accepts[0].amount, "399000000");
      terms.push([parsed.resource, parsed.accepts]);
    }
    assert.deepEqual(terms[0], terms[1]);
  });

  for (const [label, headers] of [
    ["unrelated authorization", { Authorization: "Bearer fixture" }],
    ["empty authorization", { Authorization: "" }],
    ["empty payment signature", { "Payment-Signature": "" }],
    ["unreadable payment authorization", { Authorization: "Payment fixture" }],
  ]) {
    await t.test(label, async () => {
      const reply = await fetch(origin + path, { headers });
      assert.equal(reply.status, 400);
      for (const name of ["payment-required", "www-authenticate", "payment-response", "payment-receipt"]) {
        assert.equal(reply.headers.get(name), null);
      }
      assert.deepEqual(await reply.json(), { error: "invalid_payment_credential" });
    });
  }
  assert.equal(providerCalls, 0);
});
