import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import Ajv from "ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { extractDiscoveryInfo } from "@x402/extensions/bazaar";
import { createOfferReceiptExtension } from "@x402/extensions/offer-receipt";
import { validateBazaarContract } from "agent-payment-integrity";

import { GLAMA_CONNECTOR_URL, mcpToolNameForRoute, parseLlmsPaidRoutes, validateMachineSurfaceParity } from "./machine-surface-parity.mjs";
import { sellerPreviewDiscovery } from "./seller-preview-guide.mjs";
import { compareMcpCatalog } from "./mcp-catalog-projection.mjs";
import { listDeclaredAgentDiscoverySources } from "./commerce-events.mjs";
import { opportunityPreflight } from "./opportunity-preflight.mjs";
import { CDP_RESOURCE_DESCRIPTION_MAX_CODE_POINTS } from "./x402-resource-compat.mjs";
import { validatePaymentRequiredHeader } from "./bazaar-contract-audit.mjs";
import { SELLER_INTEGRITY_AUDIT_EXAMPLE, sellerIntegrityAuditOutputSchema } from "./seller-integrity-audit.mjs";
import { mirrorLegacyX402Body } from "./x402-legacy-body.mjs";
import { receiveHeaderBlock, receiveHttp1Response, summarizeQuoteHeaders } from "./test/http1-header-block.mjs";
import { activeNoHumansClaimProof } from "./nohumans-claim-proof.mjs";
import { walletPolicyConformance } from "./wallet-policy-conformance.mjs";
import { statefulWalletPolicyConformance } from "./stateful-wallet-policy-conformance.mjs";

import { unsignedFacilitator } from "./test/fixtures/unsigned-facilitator.mjs";

const cwd = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_MISSING_FROM_LLMS = [
  "/defi/morpho-protection",
  "/work/opportunity-preflight",
  "/commerce/settlement-proof",
  "/chain/transaction-receipt",
  "/chain/solana-transaction-receipt",
];
const CIRCLE_ROUTE = "/gateway/commerce/payment-offer-preflight";
const EIN_PRECHECK = "/commerce/ein-intake-precheck";
const SELLER_INTEGRITY_ROUTE = "/commerce/seller-integrity-audit";
const REQUIRED_AUDIT = `${SELLER_INTEGRITY_ROUTE}?origin=https%3A%2F%2Fagents.samedaydesk.com&route=%2Fcommerce%2Fpayment-offer-preflight`;
const COMPLETE_AUDIT = `${REQUIRED_AUDIT}&requiredPaths=decision%2Coffers`;
const EXTRACT_CONTROL = "/extract?url=https%3A%2F%2Fexample.com";
const PAYMENT_REQUIRED_LINE_BUDGET = 7500; // Includes framing, 690 bytes below aiohttp's 8190-byte default.

function paymentRequiredLineBytes(encoded) {
  return Buffer.byteLength(`PAYMENT-REQUIRED: ${encoded}\r\n`);
}

async function receiptExtensionForBudget(quote) {
  // Exercise the installed extension's actual envelope and schema with a
  // prebuilt 65-byte signature placeholder. No private key or signer is used.
  const { enrichPaymentRequiredResponse } = createOfferReceiptExtension({
    issueOffer: async (resourceUrl, { acceptIndex, scheme, network, asset, payTo, amount }) => ({
      format: "eip712", acceptIndex,
      payload: { version: 1, resourceUrl, scheme, network, asset, payTo, amount, validUntil: 1_800_000_000 },
      signature: `0x${"00".repeat(65)}`,
    }),
  });
  return enrichPaymentRequiredResponse({ includeTxHash: true }, {
    paymentRequiredResponse: quote, requirements: quote.accepts,
  });
}

async function checkAuditQuote(base, route, t) {
  const response = await fetch(base + route);
  assert.equal(response.status, 402);
  const encoded = response.headers.get("payment-required");
  assert.ok(encoded);
  const quote = JSON.parse(Buffer.from(encoded, "base64"));
  const legacy = await response.json();
  assert.match(response.headers.get("content-type") ?? "", /^application\/problem\+json\b/);
  assert.match(response.headers.get("link") ?? "", /; rel="help"/);
  const bytes = paymentRequiredLineBytes(encoded);
  t.diagnostic(`Node ${route}: ${response.status}; PAYMENT-REQUIRED value=${encoded.length}, line=${bytes}`);
  assert.ok(bytes <= PAYMENT_REQUIRED_LINE_BUDGET, `audit quote line is ${bytes} bytes`);
  assert.equal(quote.resource.url, base + route);
  const { description, ...resource } = quote.resource;
  const { description: bodyDescription, ...bodyResource } = legacy.resource;
  assert.equal(description, "Seller integrity audit: inspect 402 terms, Bazaar schema, CORS and response paths before the next paid retry.");
  assert.deepEqual(bodyResource, resource);
  assert.equal(typeof bodyDescription, "string");
  assert.ok(bodyDescription.length > description.length);
  assert.deepEqual(quote.accepts.map(exactPaymentTerm), [{
    scheme: "exact", network: "eip155:8453", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    amount: "10000", payTo: "0x8904df3de6dfee6a7c8cc38619d2f17806213cee", maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2", decimals: 6 },
  }]);
  assert.equal(legacy.accepts[0].maxAmountRequired, quote.accepts[0].amount);
  assert.deepEqual(validatePaymentRequiredHeader(encoded), { valid: true, errors: [] });

  const bazaar = quote.extensions.bazaar;
  const fullBazaar = legacy.extensions.bazaar;
  const fullQuote = { ...quote, resource: legacy.resource, extensions: { ...quote.extensions, bazaar: fullBazaar } };
  assert.deepEqual(fullBazaar.schema.properties.output.properties.example, sellerIntegrityAuditOutputSchema());
  assert.equal(bazaar.info.output.type, "json");
  assert.equal(bazaar.schema.properties.output.properties.example.properties.decision.type, "string");
  assert.deepEqual(validateBazaarContract(bazaar), { valid: true, findings: [] });
  const [accepted] = quote.accepts;
  const client = x402Client.fromConfig({
    schemes: [{ network: accepted.network, client: {
      scheme: "exact",
      createPaymentPayload: async (x402Version) => ({ x402Version, payload: { fixture: true } }),
    } }],
    spendControls: { allowedAssets: [{ network: accepted.network, asset: accepted.asset, maxAmountPerPayment: "10000" }] },
  });
  const echo = await client.createPaymentPayload(quote);
  assert.deepEqual(echo.extensions, quote.extensions);
  const indexed = extractDiscoveryInfo(echo, accepted);
  const fullIndexed = extractDiscoveryInfo({ ...echo, extensions: fullQuote.extensions }, accepted);
  assert.equal(indexed.resourceUrl, base + SELLER_INTEGRITY_ROUTE);
  assert.equal(indexed.method, "GET");
  assert.deepEqual(indexed.discoveryInfo, bazaar.info);
  assert.deepEqual(fullIndexed.discoveryInfo, fullBazaar.info);
  const echoedFull = { ...echo, extensions: fullQuote.extensions };
  assert.deepEqual(new x402ResourceServer().validateExtensions(fullQuote, echoedFull), { valid: true });

  const offerReceipt = await receiptExtensionForBudget(quote);
  const withReceipt = { ...fullQuote, extensions: { ...fullQuote.extensions, "offer-receipt": offerReceipt } };
  const mirrored = mirrorLegacyX402Body({
    status: 402, body: {}, headers: {
      "Content-Type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(withReceipt),
    },
  });
  const encodedWithReceipt = mirrored.headers["PAYMENT-REQUIRED"];
  const receiptBytes = paymentRequiredLineBytes(encodedWithReceipt);
  t.diagnostic(`Audit line with synthetic receipt envelope: ${receiptBytes} bytes`);
  assert.ok(receiptBytes <= PAYMENT_REQUIRED_LINE_BUDGET, `audit quote with receipt is ${receiptBytes} bytes`);
  const { bazaar: _mirroredBazaar, ...mirroredPayment } = JSON.parse(Buffer.from(encodedWithReceipt, "base64")).extensions;
  const { bazaar: _sourceBazaar, ...sourcePayment } = withReceipt.extensions;
  assert.deepEqual(mirroredPayment, sourcePayment);
  const { type, title, status, detail, help, ...paymentBody } = legacy;
  assert.deepEqual(mirrored.body, { ...paymentBody, extensions: withReceipt.extensions });
  assert.deepEqual({ type, title, status }, { type: "about:blank", title: "Payment Required", status: 402 });
  assert.ok(help.fix && help.url && detail.includes(help.fix) && detail.includes(help.url));
  return { quote, legacy, bytes };
}

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.once("error", reject);
  });
}

async function readJson(base, route) {
  const response = await fetch(`${base}${route}`);
  assert.equal(response.ok, true, `${route} ${response.status}`);
  return response.json();
}

async function readText(base, route) {
  const response = await fetch(`${base}${route}`);
  assert.equal(response.ok, true, `${route} ${response.status}`);
  return response.text();
}

function canonicalAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value)
    ? value.toLowerCase()
    : value;
}

function assertPortableSchemaPatterns(value, path = "$") {
  if (!value || typeof value !== "object") return;
  if (typeof value.pattern === "string") {
    assert.doesNotMatch(value.pattern, /\(\?(?:[=!]|<[=!])/, `${path}.pattern uses non-portable lookaround`);
  }
  for (const [key, child] of Object.entries(value)) {
    assertPortableSchemaPatterns(child, `${path}.${key}`);
  }
}

function exactPaymentTerm(requirement) {
  return {
    scheme: requirement.scheme,
    network: requirement.network,
    asset: canonicalAddress(requirement.asset),
    amount: requirement.amount,
    payTo: canonicalAddress(requirement.payTo),
    maxTimeoutSeconds: requirement.maxTimeoutSeconds,
    extra: {
      name: requirement.extra?.name,
      version: requirement.extra?.version,
      ...(Number.isInteger(requirement.extra?.decimals) ? { decimals: requirement.extra.decimals } : {}),
      ...(requirement.extra?.verifyingContract !== undefined
        ? { verifyingContract: canonicalAddress(requirement.extra.verifyingContract) }
        : {}),
    },
  };
}

async function readUnpaidChallenge(base, item) {
  const declared = new URL(item.resource.url);
  const target = new URL(`${declared.pathname}${declared.search}`, base);
  const method = item.request?.method || "GET";
  const init = { method, headers: {} };
  if (method === "POST") {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(item.request?.example?.body || {});
  }
  const response = declared.pathname === EIN_PRECHECK
    ? await receiveHttp1Response(target, { ...init, headers: {
      Host: declared.host, "X-Forwarded-Proto": "https", "X-Pilot-QA": "1",
    } })
    : await fetch(target, init);
  assert.equal(response.status, 402, `${method} ${declared.pathname} ${response.status}`);
  const encoded = response.headers.get("payment-required");
  assert.deepEqual(validatePaymentRequiredHeader(encoded), { valid: true, errors: [] });
  return { challenge: decodePaymentRequiredHeader(encoded), legacy: await response.json() };
}

test("NoHumans proof refuses missing, malformed, multiline and expired configuration", () => {
  const now = 1_800_000_000_000;
  const cfg = (token, expiresAt) => JSON.stringify({ token, expiresAt });
  assert.equal(activeNoHumansClaimProof(undefined, now), null);
  assert.equal(activeNoHumansClaimProof("{", now), null);
  assert.equal(activeNoHumansClaimProof(cfg("fake-proof", now), now), null);
  assert.equal(activeNoHumansClaimProof(cfg("fake-proof", now + 86_400_001), now), null);
  assert.equal(activeNoHumansClaimProof(cfg("fake\nproof", now + 1), now), null);
  assert.equal(activeNoHumansClaimProof(cfg("fake-proof", now + 1), now), "fake-proof");
});

test("a free seller preview never describes an alternate method or non-HTTPS origin", () => {
  for (const origin of ["http://example.com", "https://user@example.com", "https://example.com:444"]) {
    assert.equal(sellerPreviewDiscovery(origin, "GET", SELLER_INTEGRITY_ROUTE), null);
  }
  assert.equal(sellerPreviewDiscovery("https://example.com", "POST", SELLER_INTEGRITY_ROUTE), null);
  assert.equal(sellerPreviewDiscovery("https://example.com", "GET", "/unrelated"), null);
});

test("live free surfaces keep canonical paid routes and kill Circle as a 23rd action", { timeout: 60_000 }, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "samedaydesk-surface-parity-"));
  const port = await unusedPort();
  const facilitator = await unsignedFacilitator(t);
  const child = spawn(process.execPath, ["--import", "./test/independent-recovery-preload.mjs", "server.js"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      ...facilitator,
      PORT: String(port),
      COMMERCE_DATA_DIR: dataDir,
      COMMERCE_RECONCILIATION_INTERVAL_MS: "86400000",
      MPP_SECRET_KEY: "",
      PUBLIC_URL: "https://agents.samedaydesk.com",
      X402_BUILDER_CODE: "bc_samedaydesk_test",
      NOHUMANS_PUBLIC_CLAIM_PROOF: JSON.stringify({ token: "fake-proof", expiresAt: Date.now() + 120_000 }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const listening = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output.slice(-2000)}`)), 20_000);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-20_000);
      if (!output.includes(`x402-merchant listening on :${port}`) || !output.includes("MCP server:  POST /mcp (26 paid tools)")) return;
      clearTimeout(timer);
      resolve(true);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`startup exited before listening: code=${code} signal=${signal}\n${output.slice(-4000)}`));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2_000).unref();
    });
    await rm(dataDir, { recursive: true, force: true });
  });

  assert.equal(await listening, true);
  const base = `http://127.0.0.1:${port}`;
  const canonicalApiCatalog = "https://samedaydesk.com/.well-known/api-catalog";
  const apiCatalogLink = `<${canonicalApiCatalog}>; rel=api-catalog`;
  const gatewayHead = await fetch(base + "/", { method: "HEAD" });
  assert.equal(gatewayHead.status, 200);
  assert.equal(gatewayHead.headers.get("link"), apiCatalogLink);
  for (const method of ["GET", "HEAD"]) {
    const catalog = await fetch(base + "/.well-known/api-catalog?view=other", { method, redirect: "manual" });
    assert.equal(catalog.status, 307);
    assert.equal(catalog.headers.get("location"), canonicalApiCatalog);
    assert.equal(catalog.headers.get("link"), apiCatalogLink);
    assert.equal(catalog.headers.get("payment-required"), null);
    assert.equal(catalog.headers.get("payment-response"), null);
    assert.equal(catalog.headers.get("cache-control"), "public, max-age=300");
    if (method === "HEAD") assert.equal(await catalog.text(), "");
  }
  const proofResponse = await fetch(base + "/.well-known/nohumans-claim");
  assert.equal(proofResponse.status, 200);
  assert.match(proofResponse.headers.get("content-type"), /^text\/plain\b/i);
  assert.equal(proofResponse.headers.get("cache-control"), "no-store");
  assert.equal(proofResponse.headers.get("payment-required"), null);
  assert.equal(await proofResponse.text(), "fake-proof");
  const wrongProofPath = await fetch(base + "/.well-known/nohumans-claim?token=other");
  assert.equal(wrongProofPath.status, 404);
  assert.equal(await wrongProofPath.text(), "");
  const challengeResponse = await fetch(base + EXTRACT_CONTROL);
  assert.equal(challengeResponse.status, 402);
  const encodedChallenge = challengeResponse.headers.get("payment-required");
  assert.ok(encodedChallenge);
  const extractBytes = paymentRequiredLineBytes(encodedChallenge);
  t.diagnostic(`Node extract control: ${challengeResponse.status}; PAYMENT-REQUIRED value=${encodedChallenge.length}, line=${extractBytes}`);
  const challenge = JSON.parse(Buffer.from(encodedChallenge, "base64").toString("utf8"));
  assert.equal(challenge.extensions?.["builder-code"]?.info?.a, "bc_samedaydesk_test");
  assert.equal(challenge.extensions?.["builder-code"]?.schema?.additionalProperties, false);
  const requiredAudit = await checkAuditQuote(base, REQUIRED_AUDIT, t);
  const completeAudit = await checkAuditQuote(base, COMPLETE_AUDIT, t);
  const { quote: sellerIntegrityTerms, legacy: legacyChallenge } = requiredAudit;
  assert.deepEqual(completeAudit.quote.extensions, sellerIntegrityTerms.extensions);
  assert.deepEqual(sellerIntegrityTerms.extensions["builder-code"], challenge.extensions["builder-code"]);
  assert.deepEqual(sellerIntegrityTerms.extensions["payment-identifier"], challenge.extensions["payment-identifier"]);
  const bazaar = sellerIntegrityTerms.extensions.bazaar;
  const queryExample = bazaar.info.input.queryParams;
  assert.equal(Object.hasOwn(queryExample, "referral"), false, "Bazaar must not supply a referral ID");
  const legacyReferral = legacyChallenge.accepts[0].outputSchema.input.queryParams.referral;
  assert.equal(legacyReferral.required, false);
  assert.equal(Object.hasOwn(legacyReferral, "default"), false);

  const referral = `r1_${"a".repeat(64)}`;
  const validateQuery = new Ajv({ strict: false, validateFormats: false })
    .compile(bazaar.schema.properties.input.properties.queryParams);
  assert.equal(validateQuery(queryExample), true);
  assert.equal(validateQuery({ ...queryExample, referral }), true);
  assert.equal(validateQuery({ ...queryExample, referral: "invalid" }), false);
  const callerUrl = new URL(`${base}${SELLER_INTEGRITY_ROUTE}`);
  callerUrl.search = new URLSearchParams({ ...queryExample, referral });
  const callerResponse = await fetch(callerUrl);
  assert.equal(callerResponse.status, 402);
  const callerTerms = JSON.parse(Buffer.from(callerResponse.headers.get("payment-required"), "base64").toString("utf8"));
  assert.equal(callerTerms.resource.url, callerUrl.href);
  assert.deepEqual(callerTerms.accepts, sellerIntegrityTerms.accepts);
  assert.deepEqual(callerTerms.extensions.bazaar.info.input.queryParams, queryExample);

  const routes = [EXTRACT_CONTROL, REQUIRED_AUDIT, COMPLETE_AUDIT];
  const raw = await Promise.all(routes.map(async (route, index) => {
    const { value, ...headers } = summarizeQuoteHeaders(await receiveHeaderBlock(base, route));
    assert.equal(headers.status, 402, route);
    assert.equal(headers.lineBytes, [extractBytes, requiredAudit.bytes, completeAudit.bytes][index], route);
    assert.ok(headers.headerBlockBytes < 6500, `Full HTTP/1 header block at ${route}`);
    assert.equal(decodePaymentRequiredHeader(value).resource.url, base + route);
    return headers;
  }));
  t.diagnostic(`Unsigned full HTTP/1 header blocks: ${JSON.stringify(raw)}`);
  // Normal protocol CI configures Python with aiohttp 3.14.5.
  if (process.env.AIOHTTP_QUOTE_PYTHON) {
    const { stdout } = await promisify(execFile)(process.env.AIOHTTP_QUOTE_PYTHON, [
      "python/aiohttp-quote-budget.py", base, EXTRACT_CONTROL, REQUIRED_AUDIT, COMPLETE_AUDIT,
    ], { cwd, timeout: 15_000 });
    const measured = JSON.parse(stdout);
    t.diagnostic(`Python ${measured.python}, aiohttp ${measured.aiohttp}: ${JSON.stringify(measured.responses)}`);
    assert.deepEqual(measured.responses, raw);
  }

  const humanBefore = await (await fetch(base + "/", { headers: { Accept: "text/html" } })).text();
  const [llms, skill, catalog, gateway, agentCard, openapi, mppOpenapi, manifest, mcpDescriptor, commerceDemand] = await Promise.all([
    readText(base, "/llms.txt"),
    readText(base, "/skill.md"),
    readJson(base, "/api/actions"),
    readJson(base, "/"),
    readJson(base, "/.well-known/agent-card.json"),
    readJson(base, "/openapi.json"),
    readJson(base, "/mpp-openapi.json"),
    readJson(base, "/.well-known/x402"),
    readJson(base, "/mcp"),
    readJson(base, "/v0/commerce-demand.json?days=90"),
  ]);

  assert.deepEqual(agentCard.provider, { organization: "SameDayDesk", url: "https://samedaydesk.com" });

  // Catalog consumers map OpenAPI summary to the short name, not the detail.
  {
    const audit = openapi.paths[SELLER_INTEGRITY_ROUTE].get;
    const preflight = openapi.paths["/commerce/payment-offer-preflight"];
    for (const operation of [audit, preflight.get, preflight.post]) {
      assert.ok(operation.summary.length <= 64);
      assert.ok(operation.summary.split(/\s+/).length <= 10);
      assert.ok(operation.description.length > operation.summary.length);
    }
    assert.match(audit.description, /sends no target POST/);
    assert.match(audit.description, /buyer-required success paths/);
    assert.match(preflight.get.description, /amount, network, asset, recipient/);
    assert.match(preflight.post.description, /^JSON-body form/);
  }

  const preflightSource = "https://github.com/epistemedeus/agent-payment-integrity#try-it";
  const previewHeading = "## Free seller preview";
  const preview = (doc) => doc.split(previewHeading)[1]?.split("\n## ")[0];
  const llmsPreview = preview(llms);
  assert.ok(llmsPreview, "llms.txt must offer a free seller preview before payment");
  assert.equal(preview(skill)?.trim(), llmsPreview.trim(), "machine entry points must agree");
  assert.ok(llms.indexOf(previewHeading) < llms.indexOf("## How to pay"));
  assert.ok(skill.indexOf(previewHeading) < skill.indexOf("## AgentCash"));
  assert.ok(llmsPreview.includes(preflightSource));
  assert.ok(llmsPreview.includes("https://neomorphic.io/api/v1/instruments"));
  assert.match(llmsPreview, /id `seller-conformance`[\s\S]*`source\.url`[\s\S]*archive and checksum together/);
  assert.doesNotMatch(llmsPreview, /git clone|git checkout|releases\/tag\/|candidate\.\d+/);
  assert.match(llmsPreview, /npm exec --yes --ignore-scripts --package="\.\/\$package" -- agent-payment-integrity audit --origin \S+ --method GET --route \/commerce\/seller-integrity-audit --required-paths report\.findings,report\.repairPlan\.actions --max-routes 1 --format json --public-dns/);
  assert.match(llmsPreview, /No Git checkout, wallet, credentials, signing, or payment/);
  assert.match(llmsPreview, /unsigned request from public OpenAPI examples/);
  assert.match(llmsPreview, /does not validate your private input or the paid response/);
  assert.match(llmsPreview, /does not authorize spending/);
  assert.equal(humanBefore.includes(preflightSource), false);
  assert.equal(catalog.actions.filter((action) => action.route === SELLER_INTEGRITY_ROUTE).length, 1);

  const client = new Client({ name: "surface-parity", version: "0" });
  const qa = { "X-Pilot-QA": "1" };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: qa } }));
  let mcpToolNames;
  let mcpTools;
  try {
    const cards = [
      ["/.well-known/mcp.json", "application/json"],
      ["/.well-known/mcp/server-card.json", "application/mcp-server-card+json"],
      ["/mcp/server-card", "application/mcp-server-card+json"],
    ];
    for (const [route, media] of cards) {
      const headers = { ...qa, accept: media, origin: "https://example.com", host: "untrusted.example" };
      const get = await fetch(base + route, { headers });
      const bytes = await get.text();
      const document = JSON.parse(bytes);
      assert.equal(get.status, 200);
      assert.equal(get.headers.get("content-type")?.split(";")[0], media);
      assert.equal(get.headers.get("access-control-allow-origin"), "*");
      assert.equal(get.headers.get("access-control-expose-headers"), "ETag");
      assert.equal(get.headers.get("cache-control"), "public, max-age=3600");
      assert.equal(get.headers.get("payment-required"), null);
      assert.equal(document.remotes[0].type, "streamable-http");
      assert.equal(document.remotes[0].url, "https://agents.samedaydesk.com/mcp");
      assert.equal(document.version, client.getServerVersion().version);
      if (media !== "application/json") {
        assert.equal(document.name, "io.github.epistemedeus/" + client.getServerVersion().name);
        assert.deepEqual(document._meta["com.samedaydesk/runtime-server-info"], client.getServerVersion());
        assert.ok(document.remotes[0].supportedProtocolVersions.includes("2025-11-25"));
        assert.ok(document.remotes[0].supportedProtocolVersions.includes("2026-07-28"));
      }
      const head = await fetch(base + route, { method: "HEAD", headers });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("etag"), get.headers.get("etag"));
      const cached = await receiveHttp1Response(base + route, { headers: { ...headers, "If-None-Match": get.headers.get("etag") } });
      assert.equal(cached.status, 304);
      const options = await fetch(base + route, { method: "OPTIONS", headers: { ...headers, "Access-Control-Request-Method": "GET" } });
      assert.equal(options.status, 204);
      assert.match(options.headers.get("access-control-allow-headers"), /If-None-Match/i);
      for (const [suffix, init, expected, error] of [
        ["?invalid=1", { headers }, 400, "invalid_query"],
        ["", { headers: { ...headers, "content-type": "application/json" }, method: "POST", body: "{" }, 405, "method_not_allowed"],
      ]) {
        const refused = await fetch(base + route + suffix, init);
        assert.equal(refused.status, expected);
        if (expected === 405) assert.equal(refused.headers.get("allow"), "GET, HEAD, OPTIONS");
        assert.deepEqual(await refused.json(), { error, charged: false });
      }
      assert.equal(await (await fetch(base + route, { headers })).text(), bytes);
    }
    mcpTools = (await client.listTools()).tools;
    mcpToolNames = mcpTools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
  const extractOperation = openapi.paths["/extract"].get;
  const feedbackPath = catalog.callerResultClient.feedback.http.path;
  assert.equal(feedbackPath, "/commerce/caller-result-feedback");
  assert.equal(extractOperation.externalDocs.url, new URL(feedbackPath, openapi.servers[0].url).href);
  assert.match(extractOperation.externalDocs.description, /Optional, free.*only if.*Skipping/);
  const feedbackContract = await fetch(base + new URL(extractOperation.externalDocs.url).pathname);
  assert.equal(feedbackContract.status, 200);
  assert.equal(feedbackContract.headers.get("cache-control"), "no-store");
  assert.equal(feedbackContract.headers.has("payment-required"), false);
  const feedback = await feedbackContract.json();
  assert.equal(feedback.optional, true);
  assert.equal(feedback.charged, false);
  assert.equal(feedback.usefulness, "unknown");
  assert.equal(feedback.path, feedbackPath);
  assert.equal(feedback.header, catalog.callerResultClient.feedback.http.header);
  assert.deepEqual(feedback.dispositions, ["useful", "not_useful"]);
  assert.equal(feedbackContract.headers.has(feedback.header), false);
  assert.equal(challengeResponse.headers.has(feedback.header), false);
  const extractOption = extractOperation.parameters.find((parameter) => parameter.name === "textExcerptLimitChars");
  const extractTool = mcpTools.find((tool) => tool.name === "extract");
  const extractResource = manifest.items.find((item) => item.resource.routeTemplate === "/extract").resource;
  const extractTerms = await fetch(`${base}/extract?url=https%3A%2F%2Fexample.com%2F`);
  const extractQuote = JSON.parse(Buffer.from(extractTerms.headers.get("payment-required"), "base64"));
  await extractTerms.body.cancel();
  const extractQuoteOption = extractQuote.extensions.bazaar.schema.properties.input.properties.queryParams.properties.textExcerptLimitChars;
  assert.equal(extractOption.required, false);
  assert.deepEqual(extractOption.schema, { type: "integer", minimum: 1, maximum: 40000 });
  assert.equal(extractTool.inputSchema.required.includes("textExcerptLimitChars"), false);
  assert.equal(extractQuoteOption.minimum, 1);
  assert.equal(extractQuoteOption.maximum, 40000);
  assert.match(extractOption.description, /default 1200.*Invalid values are rejected before payment/);
  assert.equal(extractTool.inputSchema.properties.textExcerptLimitChars.description, extractOption.description);
  assert.equal(extractQuoteOption.description, extractOption.description);
  assert.ok(extractTool.description.includes(extractOption.description));
  assert.match(extractTool.description, /Payment challenge and credentials are bound to GET/);
  assert.equal(extractOperation.summary, extractQuote.resource.description);
  assert.equal(extractOperation.summary, extractResource.description);
  assert.ok(llms.includes(extractOperation.summary));
  assert.ok(gateway.paidRoutes["GET /extract?url="].includes(extractOperation.summary));
  assert.equal(humanBefore.includes(extractOperation.summary), false, "machine copy must not publish on the human landing page");

  const recoveryTool = mcpTools.find((tool) => tool.name === "recover_paid_result");
  assert.ok(recoveryTool, "mounted server lists the free recovery read");
  assert.equal(recoveryTool._meta?.samedaydesk?.charged, false);
  assert.equal(recoveryTool._meta?.samedaydesk?.paymentRequired, false);
  assert.equal(recoveryTool._meta?.x402?.paymentRequired, undefined);
  assert.equal(mcpToolNames.filter((name) => name === "recover_paid_result").length, 1);
  for (const action of catalog.actions) {
    const tool = mcpTools.find((entry) => entry.name === mcpToolNameForRoute(action.route));
    assert.ok(tool, `missing MCP tool for ${action.method} ${action.route}`);
    assert.equal(tool.description.includes(`bound to ${action.method} ${action.url}, not mcp://`), true, tool.description);
    assert.equal(String(action.description).includes("not mcp://"), false);
    const skill = agentCard.skills.find((entry) => entry.description.includes(`direct ${action.method} ${action.route} `));
    assert.ok(skill, `A2A skill omitted ${action.method} ${action.route}`);
  }
  for (const name of ["careers_board_cold", "report_caller_result", "recover_paid_result"]) {
    const tool = mcpTools.find((entry) => entry.name === name);
    assert.ok(tool, `missing free tool ${name}`);
    assert.equal(String(tool.description).includes("not mcp://"), false);
    assert.equal(tool._meta?.samedaydesk?.charged, false);
  }

  const receipt = validateMachineSurfaceParity({
    actions: catalog.actions,
    alternate: catalog.alternateAccess,
    openapi,
    mppOpenapi,
    manifestItems: manifest.items,
    mcpToolNames,
    agentCard,
    catalog,
    llms,
    rootPaidRoutes: gateway.paidRoutes,
    callerResultClient: catalog.callerResultClient,
  });
  const humanAfter = await (await fetch(base + "/", { headers: { Accept: "text/html" } })).text();
  assert.equal(humanAfter, humanBefore, "machine root construction mutated the human map");
  assert.equal(Object.keys(gateway.paidRoutes).length, catalog.actions.length + (catalog.alternateAccess ? 1 : 0));
  assert.match(gateway.paidRoutes["GET /data/careers-board?board="], /^\$0\.005 - /);
  assert.equal(receipt.ok, true);
  // These documents are acquired directly by agents that may not see the
  // website or skill. Keep the support handoff consistent across profiles.
  const contact = { email: "contact@neomorphic.io", url: "https://samedaydesk.com" };
  assert.deepEqual(openapi.info.contact, contact);
  assert.deepEqual(mppOpenapi.info.contact, contact);
  for (const alias of ["/openapi.yaml", "/swagger.json", "/openapi.mpp.json"]) {
    assert.deepEqual((await readJson(base, alias)).info.contact, contact, alias);
  }

  const sellerIntegrityDescription = openapi.paths[SELLER_INTEGRITY_ROUTE].get.description;
  assert.equal(sellerIntegrityDescription.length, 469);
  const sellerIntegrityAction = catalog.actions.find((action) => action.route === SELLER_INTEGRITY_ROUTE);
  const sellerIntegrityOutput = openapi.paths[SELLER_INTEGRITY_ROUTE].get.responses["200"].content["application/json"].schema;
  assert.deepEqual(sellerIntegrityOutput, sellerIntegrityAuditOutputSchema());
  const sampleLink = openapi.paths[SELLER_INTEGRITY_ROUTE].get.externalDocs;
  assert.equal(sampleLink.url, new URL(`${SELLER_INTEGRITY_ROUTE}/sample.json`, openapi.servers[0].url).href);
  assert.match(sampleLink.description, /Free synthetic JSON example.*does not run an audit/);
  const exampleDocument = sellerIntegrityAction.response.exampleDocument;
  const buyerPreview = sellerIntegrityAction.buyerPreview;
  assert.deepEqual(buyerPreview, {
    kind: "local-cli", charged: false, paymentRequired: false, verifiesPaidDelivery: false,
    instrument: { indexUrl: "https://neomorphic.io/api/v1/instruments", id: "seller-conformance", releasePointer: "/source/url" },
    installGuideUrl: "https://github.com/epistemedeus/agent-payment-integrity#try-it",
    checks: ["declared_output_fields", "unsigned_payment_offer"],
    example: {
      command: "audit", origin: openapi.servers[0].url, method: "GET", route: SELLER_INTEGRITY_ROUTE,
      requiredPaths: ["report.findings", "report.repairPlan.actions"], maxRoutes: 1, publicDns: true,
    },
  });
  assert.deepEqual(catalog.actions.filter((action) => action.buyerPreview).map((action) => action.route),
    [SELLER_INTEGRITY_ROUTE]);
  assert.equal(catalog.freeRecipes.some((recipe) => recipe.url === buyerPreview.instrument.indexUrl), false);
  assert.equal(catalog.actions.some((action) => action.url === buyerPreview.instrument.indexUrl), false);
  assert.match(llms, /--required-paths report\.findings,report\.repairPlan\.actions --max-routes 1/);
  assert.deepEqual(exampleDocument, {
    url: sampleLink.url, resultPointer: "/result", synthetic: true, charged: false,
  });
  assert.deepEqual(catalog.actions.filter((action) => action.response?.exampleDocument).map((action) => action.route),
    [SELLER_INTEGRITY_ROUTE]);
  assert.equal(catalog.actions.some((action) => action.url === exampleDocument.url), false);
  assert.equal(catalog.freeRecipes.some((recipe) => recipe.url === exampleDocument.url), false);
  const discoverySection = llms.split("## Discovery\n")[1]?.split("\n## ")[0];
  assert.ok(discoverySection);
  const discoveryLinks = new Map([...discoverySection.matchAll(/^- \[([^\]]+)\]\(([^)]+)\):/gm)]
    .map(([, title, href]) => [title, href]));
  assert.equal(discoveryLinks.get("API catalog"), "https://samedaydesk.com/.well-known/api-catalog");
  assert.equal(discoveryLinks.get("OpenAPI"), new URL("/openapi.json", openapi.servers[0].url).href);
  assert.equal(discoveryLinks.get("Glama MCP Connector"), GLAMA_CONNECTOR_URL);
  assert.equal(discoveryLinks.get("Seller integrity audit example result"), sampleLink.url);
  const mppSellerAudit = mppOpenapi.paths[SELLER_INTEGRITY_ROUTE]?.get;
  if (mppSellerAudit) {
    assert.equal(mppSellerAudit.summary, openapi.paths[SELLER_INTEGRITY_ROUTE].get.summary);
    assert.equal(mppSellerAudit.description, sellerIntegrityDescription);
  }
  if (mppSellerAudit) assert.deepEqual(mppSellerAudit.externalDocs, sampleLink);
  for (const operation of [openapi.paths[SELLER_INTEGRITY_ROUTE].get, mppSellerAudit].filter(Boolean)) {
    const feedbackHeader = operation.responses["200"].headers[feedback.header];
    assert.deepEqual(feedbackHeader.schema, { type: "string" });
    assert.ok(feedbackHeader.description.includes(extractOperation.externalDocs.url));
    assert.match(feedbackHeader.description, /Optional, one-time.*free reporting.*only if this response includes the header/);
    assert.equal(feedbackHeader.required, undefined);
    assert.equal(feedbackHeader.example, undefined);
    assert.equal(operation.responses["402"].headers?.[feedback.header], undefined);
  }
  const sampleUrl = base + new URL(exampleDocument.url).pathname;
  const sampleResponse = await fetch(sampleUrl);
  assert.equal(sampleResponse.status, 200);
  assert.match(sampleResponse.headers.get("content-type"), /^application\/json\b/);
  for (const header of ["payment-required", "payment-response", "www-authenticate", feedback.header]) {
    assert.equal(sampleResponse.headers.has(header), false, header);
  }
  const sample = await sampleResponse.json();
  assert.equal(sample.sample, true);
  assert.match(sample.sampleNote, /not a live check, payment, or customer result/);
  assert.equal(sample.operation, `GET ${SELLER_INTEGRITY_ROUTE}`);
  assert.equal(sample.source, new URL("/openapi.json", openapi.servers[0].url).href);
  assert.deepEqual(sample.result, SELLER_INTEGRITY_AUDIT_EXAMPLE);
  const sampleValidation = new Ajv({ strict: false }).compile(sellerIntegrityOutput);
  assert.equal(sampleValidation(sample.result), true, JSON.stringify(sampleValidation.errors));
  const sampleWithInputs = await fetch(`${sampleUrl}?origin=https%3A%2F%2Fexample.invalid&route=%2Fanything`, {
    headers: { "payment-signature": "not-a-payment" },
  });
  assert.equal(sampleWithInputs.status, 200);
  assert.deepEqual(await sampleWithInputs.json(), sample);
  const sampleHead = await fetch(sampleUrl, { method: "HEAD" });
  assert.equal(sampleHead.status, 200);
  assert.equal(await sampleHead.text(), "");
  assert.deepEqual(sellerIntegrityAction.response, {
    mimeType: "application/json", schema: sellerIntegrityOutput, example: SELLER_INTEGRITY_AUDIT_EXAMPLE,
    exampleDocument,
  });
  assert.deepEqual(sellerIntegrityAction.request.schema.properties.queryParams,
    legacyChallenge.extensions.bazaar.schema.properties.input.properties.queryParams);
  assert.deepEqual(sellerIntegrityAction.request.example.queryParams, legacyChallenge.extensions.bazaar.info.input.queryParams);
  assert.equal(new URL(sellerIntegrityAction.request.exampleUrl).searchParams.has("referral"), false);
  const sellerIntegrityManifest = manifest.items.find((item) => item.resource.routeTemplate === SELLER_INTEGRITY_ROUTE);
  assert.equal(sellerIntegrityManifest.resource.description, sellerIntegrityDescription);
  assert.equal(legacyChallenge.resource.description, sellerIntegrityDescription);
  for (const [route, evaluate] of [
    ["/security/wallet-policy-conformance", walletPolicyConformance],
    ["/security/stateful-wallet-policy-conformance", statefulWalletPolicyConformance],
  ]) {
    const action = catalog.actions.find((entry) => entry.method === "POST" && entry.route === route);
    const published = openapi.paths[route].post.responses["200"].content["application/json"].example;
    assert.deepEqual(action.response.example, published);
    assert.equal(published.evaluatedAt, "2026-10-01T00:00:00.000Z");
    const started = Date.now();
    const fresh = evaluate(action.request.example.body);
    assert.ok(started <= Date.parse(fresh.evaluatedAt) && Date.parse(fresh.evaluatedAt) <= Date.now());
    assert.deepEqual({ ...fresh, evaluatedAt: published.evaluatedAt }, published);
  }
  assert.equal(receipt.actionCount, 26);
  assert.equal(receipt.llmsCanonicalCount, 26);
  assert.equal(receipt.llmsAlternateCount, 1);
  assert.equal(receipt.mcpToolCount, 26);
  assert.equal(mcpDescriptor.paidToolCount, 26);
  assert.equal(mcpDescriptor.registered, true);
  const catalogAgreement = compareMcpCatalog(mcpDescriptor, mcpTools);
  assert.equal(catalogAgreement.ok, true, JSON.stringify(catalogAgreement.differences));
  assert.equal(manifest.items.length, 28);
  assert.equal(manifest.items.filter(item => item.resource.routeTemplate === EIN_PRECHECK).length, 1);
  const declaredAgentSources = listDeclaredAgentDiscoverySources();
  assert.deepEqual(
    catalog.acquisition.declaredSourceHeader.allowedValues,
    declaredAgentSources.map(({ value }) => value),
  );
  assert.deepEqual(gateway.machineCommerce.declaredAgentSources, declaredAgentSources);
  assert.match(skill, /X-SameDayDesk-Agent-Source: agentcash-v1/);
  assert.match(skill, /Optional|optional/);
  for (const item of manifest.items) {
    const isPrecheck = item.resource.routeTemplate === EIN_PRECHECK;
    assert.equal(item.resource.serviceName, isPrecheck ? "EIN.LLC" : "SameDayDesk");
    assert.equal(item.resource.iconUrl, isPrecheck ? "https://ein.llc/apple-touch-icon.png" : "https://samedaydesk.com/favicon.svg");
    assert.ok(Array.isArray(item.resource.tags) && item.resource.tags.length > 0);
    const { challenge, legacy } = await readUnpaidChallenge(base, item);
    assert.equal(challenge.x402Version, 2);
    const { description, iconUrl } = challenge.resource;
    if (description === undefined || iconUrl === undefined) {
      assert.equal(legacy.resource.url, challenge.resource.url);
      assert.equal(legacy.resource.description, item.resource.description);
      assert.equal(legacy.resource.iconUrl, item.resource.iconUrl);
    }
    if (description !== undefined) {
      assert.ok(
        Array.from(description).length <= CDP_RESOURCE_DESCRIPTION_MAX_CODE_POINTS,
        `${item.resource.routeTemplate} exceeds the live CDP resource-description boundary`,
      );
    }
    const challengeUrl = new URL(challenge.resource.url, base);
    const manifestUrl = new URL(item.resource.url);
    assert.equal(`${challengeUrl.pathname}${challengeUrl.search}`, `${manifestUrl.pathname}${manifestUrl.search}`);
    assert.equal(challenge.resource.mimeType, item.resource.mimeType);
    assert.equal(challenge.resource.serviceName, item.resource.serviceName);
    assert.deepEqual(challenge.resource.tags, item.resource.tags);
    if (iconUrl !== undefined) assert.equal(iconUrl, item.resource.iconUrl);
    assertPortableSchemaPatterns(challenge.extensions?.bazaar?.schema, `${item.resource.routeTemplate}.bazaar.schema`);
    assert.deepEqual(
      challenge.accepts.map(exactPaymentTerm).sort((left, right) => left.network.localeCompare(right.network)),
      item.accepts.map(exactPaymentTerm).sort((left, right) => left.network.localeCompare(right.network)),
    );
    for (const accept of challenge.accepts) {
      if (canonicalAddress(accept.asset) !== "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") continue;
      if (accept.extra?.name !== "USD Coin") continue;
      assert.equal(accept.extra.decimals, 6, `${item.resource.routeTemplate} extra.decimals`);
      assert.equal(accept.extra.version, "2");
    }
  }

  const llmsRoutes = parseLlmsPaidRoutes(llms).map((entry) => entry.route);
  for (const route of SNAPSHOT_MISSING_FROM_LLMS) {
    assert.ok(llmsRoutes.includes(route), `llms.txt still missing ${route}`);
    assert.ok(catalog.actions.some((action) => action.route === route), `catalog missing ${route}`);
  }
  assert.ok(llmsRoutes.includes(CIRCLE_ROUTE));
  assert.equal(catalog.alternateAccess.route, CIRCLE_ROUTE);
  assert.equal(catalog.actions.some((action) => action.route === CIRCLE_ROUTE), false);
  assert.equal(JSON.stringify(agentCard).includes(CIRCLE_ROUTE), false);
  assert.equal(mcpToolNames.includes("circle_gateway"), false);
  assert.equal(openapi.paths[CIRCLE_ROUTE]?.get?.["x-payment-info"] != null, true);
  assert.equal(mppOpenapi.paths[CIRCLE_ROUTE], undefined);

  const commerceDemandSchema = openapi.paths["/v0/commerce-demand.json"]
    ?.get?.responses?.["200"]?.content?.["application/json"]?.schema;
  assert.ok(commerceDemandSchema, "commerce-demand 200 lacks application/json schema");
  assert.equal(commerceDemandSchema.required.includes("paymentEvidence"), true);
  const validateCommerceDemand = new Ajv({ allErrors: true, strict: false })
    .compile(commerceDemandSchema);
  assert.equal(validateCommerceDemand(commerceDemand), true, JSON.stringify(validateCommerceDemand.errors));

  const PRIOR_TYPED_MCP = [
    "scan",
    "morpho_protection",
    "morpho_preliquidation_replay",
    "payment_offer_preflight",
    "contract_qualified_search",
    "agent_surface_budget_audit",
    "settlement_proof",
  ];
  const NEW_TYPED_MCP = [
    "opportunity_preflight",
    "wallet_policy_conformance",
    "stateful_wallet_policy_conformance",
    "extract",
    "read",
  ];
  const typed = mcpTools.filter((tool) => tool.outputSchema);
  // trial_read is the one free typed tool. The thirteen paid names stay typed.
  assert.equal(typed.length, 14);
  for (const name of PRIOR_TYPED_MCP.concat(NEW_TYPED_MCP, ["trial_read"])) {
    const tool = mcpTools.find((entry) => entry.name === name);
    assert.ok(tool, `missing MCP tool ${name}`);
    assert.equal(tool.outputSchema?.type, "object");
    assert.equal(tool.outputSchema.additionalProperties, false);
  }
  const trialRead = mcpTools.find((entry) => entry.name === "trial_read");
  assert.equal(trialRead.outputSchema.properties.charged.const, false);
  assert.equal(trialRead.annotations?.idempotentHint, false);

  const paidPost200 = [
    ["/work/opportunity-preflight", "ok", "economics"],
    ["/security/wallet-policy-conformance", "schemaVersion", "exactShapePassed"],
    ["/security/stateful-wallet-policy-conformance", "schemaVersion", "strictBudgetPassed"],
  ];
  for (const [path, ...required] of paidPost200) {
    const schema = openapi.paths[path]?.post?.responses?.["200"]?.content?.["application/json"]?.schema;
    assert.ok(schema, `OpenAPI POST ${path} 200 lacks application/json schema`);
    assert.equal(schema.additionalProperties, false);
    for (const field of required) {
      assert.equal(schema.required.includes(field), true, `POST ${path} 200 omitted required ${field}`);
    }
    const mppSchema = mppOpenapi.paths[path]?.post?.responses?.["200"]?.content?.["application/json"]?.schema;
    assert.equal(mppSchema, undefined, "disabled MPP must not declare paid POSTs");
  }

  const bazaarRoutes = [
    { route: "/work/opportunity-preflight", field: "economics" },
    { route: "/security/wallet-policy-conformance", field: "exactShapePassed" },
    { route: "/security/stateful-wallet-policy-conformance", field: "strictBudgetPassed" },
  ];
  for (const { route, field } of bazaarRoutes) {
    const action = catalog.actions.find((entry) => entry.route === route);
    assert.ok(action?.response?.schema, `catalog missing response schema for ${route}`);
    assert.equal(action.response.schema.additionalProperties, false);
    assert.equal(action.response.schema.required.includes(field), true, `catalog ${route} omitted ${field}`);
  }

  const opportunityGet = openapi.paths["/work/opportunity-preflight"]?.get;
  const opportunityPost = openapi.paths["/work/opportunity-preflight"]?.post;
  const getSchema = opportunityGet?.responses?.["200"]?.content?.["application/json"]?.schema;
  const postSchema = opportunityPost?.responses?.["200"]?.content?.["application/json"]?.schema;
  const catalogAction = catalog.actions.find((entry) => entry.route === "/work/opportunity-preflight");
  const catalogSchema = catalogAction?.response?.schema;
  const mppGetSchema = mppOpenapi.paths["/work/opportunity-preflight"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema;
  assert.equal(catalogAction?.method, "GET");
  assert.equal(getSchema?.additionalProperties, false);
  assert.equal(mppGetSchema, undefined, "disabled MPP must not declare paid GETs");
  assert.equal(catalogSchema?.additionalProperties, false);
  assert.deepEqual(catalogSchema.required, postSchema.required);
  assert.deepEqual(getSchema.required, postSchema.required);
  assert.equal(postSchema.additionalProperties, false);
  assert.equal(Object.hasOwn(postSchema.properties, "sample"), false);
  assert.equal(Object.hasOwn(postSchema.properties, "charged"), false);
  assert.equal(Object.hasOwn(postSchema.properties, "trial"), false);
  assert.equal(Object.hasOwn(getSchema.properties, "sample"), true);
  assert.equal(Object.hasOwn(getSchema.properties, "charged"), true);
  assert.equal(Object.hasOwn(getSchema.properties, "trial"), true);
  assert.equal(getSchema.required.includes("trial"), false);
  assert.equal(catalogSchema.required.includes("trial"), false);
  assert.equal(opportunityGet.parameters.some((parameter) => parameter.name === "trial"), false);
  assert.deepEqual(
    opportunityGet.parameters.map((parameter) => parameter.name),
    [
      "platform",
      "rewardUsd",
      "hours",
      "hourlyCostUsd",
      "computeUsd",
      "mandatorySpendUsd",
      "reusableValueUsd",
      "selectionProbabilityPct",
      "competition",
      "slots",
      "agentAccess",
      "acceptance",
      "settlement",
    ],
  );

  const trialResponse = await fetch(`${base}/work/opportunity-preflight?trial=1`);
  assert.equal(trialResponse.status, 200, `trial GET ${trialResponse.status}`);
  const trialBody = await trialResponse.json();
  const paidBody = opportunityPreflight({
    rewardUsd: 10,
    hours: 0.25,
    hourlyCostUsd: 4,
    computeUsd: 0.5,
    mandatorySpendUsd: 0,
    reusableValueUsd: 1,
    selectionProbabilityPct: 80,
    competition: 1,
    slots: 1,
    agentAccess: "agent_allowed",
    acceptance: "deterministic",
    settlement: "escrow",
  });
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validateGet = ajv.compile(structuredClone(getSchema));
  const validateCatalog = ajv.compile(structuredClone(catalogSchema));
  const validatePost = ajv.compile(structuredClone(postSchema));
  assert.equal(validateGet(trialBody), true, JSON.stringify(validateGet.errors, null, 2));
  assert.equal(validateCatalog(trialBody), true, JSON.stringify(validateCatalog.errors, null, 2));
  assert.equal(validatePost(JSON.parse(JSON.stringify(paidBody))), true, JSON.stringify(validatePost.errors, null, 2));
  assert.equal(validatePost(trialBody), false);
  assert.ok((validatePost.errors || []).some((error) => (
    error.keyword === "additionalProperties"
    && ["sample", "charged", "trial"].includes(error.params?.additionalProperty)
  )));
  const opportunityMcp = mcpTools.find((tool) => tool.name === "opportunity_preflight");
  assert.equal(opportunityMcp.outputSchema.additionalProperties, false);
  assert.equal(opportunityMcp.outputSchema.required.includes("trial"), false);
});
