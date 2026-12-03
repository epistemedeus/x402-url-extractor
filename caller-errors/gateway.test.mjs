import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendGatewayHelpLink, gatewayMcpQuoteHelp, gatewayQuoteHelp } from "./gateway.mjs";
import { capPaymentQuoteEnvelope } from "../payment-quote-envelope.mjs";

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

test("the received record is scoped to the matching refusal and preserves Link budget and order", () => {
  const req = { method: "GET", path: "/extract" };
  const link = '<https://api.neomorphic.io/api/v1/knowledge/ku_58042beb4ce674332f66100d83532ac8>; rel="help"';
  const prior = '<https://agents.samedaydesk.com/.well-known/x402>; rel="service-desc"';
  const refusal = JSON.stringify({ ok: false, error: "url must be a public HTTP or HTTPS URL", charged: false });
  const complete = (existing, padding, input = req) => {
    const fields = { Link: existing, "X-Pad": "x".repeat(padding), "Content-Type": "application/json" };
    const res = {
      getHeader: name => fields[name], getHeaders: () => fields,
      append: (name, value) => { fields[name] = [fields[name], value].flat(); },
      statusCode: 400, headersSent: false,
      end: chunk => chunk,
    };
    appendGatewayHelpLink(input, res, () => {});
    assert.equal(res.end(refusal), refusal);
    assert.equal(fields["Content-Type"], "application/json");
    return fields.Link;
  };
  assert.deepEqual(complete(prior, 0), [prior, link]);
  assert.deepEqual(complete([prior, link], 0), [prior, link]);
  assert.equal(complete(prior, 6000), prior);
  assert.equal(complete(prior, 0, { method: "GET", path: "/extract/archive" }), prior);
});

test("an irreducible 402 keeps its existing fail-closed response and evidence Link", () => {
  const req = { method: "GET", path: "/commerce/seller-integrity-audit" };
  const issue = { code: "invalid_payment_signature", detail: "Malformed credential." };
  const refusal = gatewayQuoteHelp({ status: 402, headers, body: { ...issue, charged: false } }, issue);
  const prior = '<https://agents.samedaydesk.com/.well-known/x402>; rel="service-desc"';
  const fields = Object.fromEntries(Object.entries(refusal.headers).map(([key, value]) => [key.toLowerCase(), value]));
  Object.assign(fields, { link: [prior], "x-padding": "x".repeat(6400), "x-powered-by": "Express" });
  const res = {
    statusCode: 402, headersSent: false,
    getHeader: name => fields[name.toLowerCase()],
    getHeaders: () => fields,
    setHeader: (name, value) => { fields[name.toLowerCase()] = value; },
    removeHeader: name => { delete fields[name.toLowerCase()]; },
    end: chunk => chunk,
  };
  appendGatewayHelpLink(req, res, () => {});
  capPaymentQuoteEnvelope(req, res, () => {});
  const body = JSON.parse(res.end(JSON.stringify(refusal.body)));
  assert.equal(res.statusCode, 503);
  assert.equal(body.code, "payment_offer_header_budget");
  assert.equal(body.charged, false);
  assert.deepEqual(fields.link, [prior]);
  assert.equal(fields["x-powered-by"], "Express");
  assert.equal(fields["payment-required"], undefined);
  assert.equal(fields["www-authenticate"], undefined);
});

test("merchant input refusals and unsigned audit recovery keep their existing wire contract", { timeout: 15000 }, async t => {
  const contacts = [];
  const facilitator = createServer((req, res) => {
    contacts.push([req.method, req.url]);
    if (req.method !== "GET" || req.url !== "/supported") return res.writeHead(500).end("{}");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
  });
  facilitator.listen(0, "127.0.0.1");
  await once(facilitator, "listening");
  t.after(() => new Promise(done => { facilitator.closeAllConnections(); facilitator.close(done); }));
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise(done => reservation.close(done));
  const dir = await mkdtemp(join(tmpdir(), "gateway-commons-"));
  const local = "http://127.0.0.1:" + facilitator.address().port;
  const child = spawn(process.execPath, ["--import", "./test/independent-recovery-preload.mjs", "server.js"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port), PUBLIC_URL: "https://agents.samedaydesk.com",
      FACILITATOR: "xpay", FACILITATOR_URL: local, RECOVERY_FIXTURE_URL: local, COMMERCE_DATA_DIR: dir,
      EXTRACT_BATCH_ENABLED: "1", COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(Error(output || "fixture start timed out")), 8000);
    const inspect = chunk => {
      output = (output + chunk).slice(-4000);
      if (output.includes(`x402-merchant listening on :${port}`)) { clearTimeout(timeout); resolve(); }
    };
    child.stdout.on("data", inspect);
    child.stderr.on("data", inspect);
    child.once("exit", () => { clearTimeout(timeout); reject(Error(output || "fixture exited")); });
    child.once("error", error => { clearTimeout(timeout); reject(error); });
  });
  const send = (path, { method = "GET", body, headers = {} } = {}) => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, method, headers: {
      Host: "agents.samedaydesk.com", "X-Forwarded-Proto": "https", "X-Pilot-QA": "1", Connection: "close",
      ...(body !== undefined && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }), ...headers,
    } }, async res => {
      try {
        const text = Buffer.concat(await Array.fromAsync(res)).toString();
        const fieldLines = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) fieldLines.push(res.rawHeaders[i] + ": " + res.rawHeaders[i + 1]);
        const bytes = Buffer.byteLength([`HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}`, ...fieldLines, "", ""].join("\r\n"), "latin1");
        resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text), text, bytes });
      } catch (error) { reject(error); }
    }).on("error", reject).end(body);
  });
  const audit = "/commerce/seller-integrity-audit";
  const record = id => `<https://api.neomorphic.io/api/v1/knowledge/${id}>; rel="help"`;
  const helpLinks = response => response.headers.link?.match(/<[^>]+>; rel="help"/g) ?? [];
  for (const [path, options, error, id] of [
    [audit, {}, "origin and route are required", "ku_75071fdc4fab64448098d6db05db23ba"],
    [audit + "?origin=example.com&route=%2Fx", {}, "origin must be a credential-free public HTTPS origin on port 443", "ku_75071fdc4fab64448098d6db05db23ba"],
    ["/extract?url=fixture-invalid", {}, "url must be a public HTTP or HTTPS URL", "ku_58042beb4ce674332f66100d83532ac8"],
    ["/read", {}, "url must be a public HTTP or HTTPS URL", "ku_58042beb4ce674332f66100d83532ac8"],
    ["/extract/batch", { method: "POST", body: "{}" }, "urls must be an array of 1 to 5 public HTTPS URLs", "ku_0cbf4bdb7f2a5402568bfa0cf9ae38b2"],
  ]) {
    const response = await send(path, options);
    assert.equal(response.status, 400);
    assert.equal(response.body.error, error);
    assert.equal(response.body.charged, false);
    assert.match(response.headers["content-type"], /^application\/json\b/);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(helpLinks(response), [record(id)]);
    assert.match(response.headers.link, /\/\.well-known\/x402>; rel="service-desc"/);
    assert.ok(response.bytes < 6500);
    assert.ok(!response.text.includes("fixture-invalid"));
  }

  const correctedPath = audit + "?origin=https%3A%2F%2Fexample.com&route=%2Fv1";
  const methodFailure = await send(audit, { method: "POST", body: "{}" });
  assert.equal(methodFailure.status, 405);
  assert.equal(methodFailure.headers.allow, "GET");
  assert.deepEqual(helpLinks(methodFailure), []);
  const malformed = await send("/extract/batch", { method: "POST", body: "{" });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, "invalid_json");
  assert.deepEqual(helpLinks(malformed), []);
  const unrelated = await send(correctedPath + "&method=PUT");
  assert.equal(unrelated.status, 400);
  assert.deepEqual(helpLinks(unrelated), []);
  const duplicate = await send(correctedPath + "&route=%2Fv2");
  assert.equal(duplicate.status, 400);
  assert.deepEqual(helpLinks(duplicate), []);

  const credential = await send(correctedPath, { headers: { "PAYMENT-SIGNATURE": "not-a-payment" } });
  assert.equal(credential.status, 402);
  assert.equal(credential.body.code, "invalid_payment_signature");
  assert.equal(credential.body.charged, false);
  assert.deepEqual(helpLinks(credential), [record("ku_3e6b3d2ce3a16ec8d2f05811e8197afa")]);
  assert.ok(credential.headers["payment-required"]);
  assert.ok(credential.bytes < 6500);
  assert.ok(!credential.text.includes("not-a-payment"));
  const recovery = await send(correctedPath);
  assert.equal(recovery.status, 402);
  assert.ok(recovery.headers["payment-required"]);
  assert.deepEqual(helpLinks(recovery), ['<https://neomorphic.io/commons/skill.md>; rel="help"']);
  assert.ok(recovery.bytes < 6500);
  assert.deepEqual(contacts.filter(([method, url]) => method !== "GET" || url !== "/supported"), []);
  t.diagnostic(JSON.stringify({ credentialHeaderBytes: credential.bytes, correctedUnpaidHeaderBytes: recovery.bytes }));
});
