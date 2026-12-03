import assert from "node:assert/strict";
import test from "node:test";
import { appendGatewayHelpLink, gatewayMcpQuoteHelp, gatewayQuoteHelp } from "./gateway.mjs";

const payment = {
  x402Version: 2,
  resource: { url: "https://example.invalid/extract" },
  accepts: [{ scheme: "exact", network: "eip155:8453", amount: "5000", asset: "fixture", payTo: "fixture" }],
  extensions: { "offer-receipt": { info: { signature: "fixture-signature" } } },
};
const headers = { "PAYMENT-REQUIRED": "fixture-quote", "WWW-Authenticate": "Payment fixture", "Content-Type": "application/json" };

test("help travels in the quote body while payment fields remain identical", () => {
  const response = gatewayQuoteHelp({ status: 402, headers, body: payment });
  assert.equal(response.status, 402);
  const { type, title, status, detail, help, ...legacy } = response.body;
  assert.deepEqual({ type, title, status }, { type: "about:blank", title: "Payment Required", status: 402 });
  assert.deepEqual(legacy, payment);
  assert.ok(detail.includes(help.fix) && detail.includes(help.url));
  assert.deepEqual(response.headers, headers);
  assert.deepEqual(JSON.parse(JSON.stringify(gatewayMcpQuoteHelp(payment))), { ...payment, help });
});

test("credential recovery keeps the original typed refusal and charge state", () => {
  const issue = { code: "unsupported_payment_header", detail: "Send the current payment credential." };
  const original = { status: 402, headers, body: { ...issue, error: issue.detail, charged: false } };
  const response = gatewayQuoteHelp(original, issue);
  assert.equal(response.body.code, original.body.code);
  assert.equal(response.body.error, original.body.error);
  assert.equal(response.body.charged, false);
  assert.ok(response.body.detail.startsWith(original.body.detail));
  assert.equal(response.headers["PAYMENT-REQUIRED"], original.headers["PAYMENT-REQUIRED"]);
});

test("the optional help link only fits a complete written quote with room to spare", () => {
  const projection = gatewayQuoteHelp({ status: 402, headers, body: payment });
  const body = JSON.stringify(projection.body);
  for (const [size, expected] of [[5100, true], [6100, false]]) {
    const fields = { ...projection.headers, "x-fixture-padding": "x".repeat(size) };
    const response = {
      statusCode: 402,
      headersSent: false,
      getHeader: name => fields[name],
      getHeaders: () => fields,
      setHeader: (name, value) => { fields[name] = value; },
      append: (name, value) => { fields[name] = value; },
      end: chunk => chunk,
    };
    appendGatewayHelpLink({}, response, () => {});
    assert.equal(response.end(body), body);
    assert.equal(Boolean(fields.Link), expected);
    assert.equal(fields["Content-Type"], expected ? "application/problem+json" : "application/json");
    assert.equal(fields["PAYMENT-REQUIRED"], headers["PAYMENT-REQUIRED"]);
  }
});
