import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { requestCallerObservations } from "./caller-attribution.mjs";
import { createAttributionIngress, installedAttributionIngress, safeIngressObservation } from "./traffic-ingress.mjs";
import { decodePaidSuccessEvidence } from "./http-delivery-evidence/index.mjs";
import { historicalV1Row } from "./http-delivery-evidence/test/helpers.mjs";

const NOW = Date.parse("2026-12-04T10:00:00.000Z");
const EPOCH_S = NOW / 1000;
const request = (headers = {}, peer = "192.0.2.9", rawHeaders) => ({ headers, socket: { remoteAddress: peer }, rawHeaders });
const inspect = headers => requestCallerObservations(request(headers), NOW);
const since = ms => new Date(NOW + ms).toISOString();
const week = 7 * 86400000;
const policy = {
  schema: "journey.ingress.v1", overwritesHeaders: true, receipt: "fixture-overwrite-authority",
  peerCidrs: ["192.0.2.0/24"], clientIpHeader: "cdn-client-ip",
};
const openai = { name: "GPTBot", url: "https://openai.com/gptbot.json", cidrs: ["198.51.100.0/24"] };
const anthropic = { name: "Anthropic", url: "https://claude.com/crawling/bots.json", cidrs: ["203.0.113.0/24"] };
const cut = (readAt = since(-1000), providers = [openai, anthropic]) => ({ schema: "journey.crawler-ranges.v1", readAt, providers });

test("caller product and Referer retain only fixed tokens and exact platform hosts", () => {
  const observed = inspect({
    "user-agent": "cURL/42.71 (id=private-sentinel; x@y.example; nested(Claude-User/1))",
    referer: "https://github.com:443/private-sentinel?code=private-value#letter",
    origin: "https://chatgpt.com",
  });
  assert.equal(observed.clientFamily, "curl");
  assert.equal(observed.userAgentPrefix, "curl");
  assert.equal(observed.refererHost, "github.com");
  assert.equal(observed.userAgentState, "declared");
  assert.equal(observed.refererState, "allowlisted");
  assert.doesNotMatch(JSON.stringify(observed), /private|42\.71|x@y|Claude-User|chatgpt|443/);
  assert.equal(inspect({ "user-agent": "AgentCash/1" }).clientFamily, "agentcash");
  assert.equal(inspect({ "user-agent": "mppx/1" }).clientFamily, "mppx");
  assert.equal(inspect({ "user-agent": "AgentKit/1" }).clientFamily, "agentkit");
  assert.equal(inspect({ "user-agent": "Wget/3" }).clientFamily, "other");
  const blank = inspect({ "user-agent": "Mozilla/5 (Gecko/123) Firefox/34", origin: "https://github.com" });
  assert.equal(blank.clientFamily, "browser");
  assert.equal(blank.refererState, "none");
  assert.equal(blank.refererHost, null);
  assert.equal(inspect({ referer: "" }).refererState, "invalid");
});

test("malformed, ambiguous, duplicate and tenant claims remain privacy-safe", () => {
  for (const ua of ["curl/1, Claude-User/1", "curl/1 (unclosed", "curl/1\nsecret", "x@y.example", "x".repeat(1025), ["curl", "Mozilla"]]) {
    assert.equal(inspect({ "user-agent": ua }).userAgentState, "invalid");
  }
  for (const ua of ["PrivateProduct/1 (Claude-User/1 https://github.com/curl)", "curl/1 Claude-User/1"]) {
    const result = inspect({ "user-agent": ua });
    assert.equal(result.clientFamily, "unknown");
    assert.equal(result.userAgentPrefix, null);
  }
  for (const referer of ["https://0x7f000001", "https://2130706433", "https://127.1", "https://[::ffff:192.0.2.1]",
    "https://8.8.8.8", "https://0177.0.0.1/", "https://localhost/", "https://github.com:9443/",
    "https://x:secret@github.com", "https://@github.com", "https://tenant.internal"]) {
    const observed = inspect({ referer });
    assert.equal(observed.refererState, "unsafe", referer);
    assert.equal(observed.refererHost, null);
  }
  for (const referer of ["https://alice.github.io/", "https://tenant.vercel.app", "https://evil.github.com", "https://www.github.com/"]) {
    assert.equal(inspect({ referer }).refererState, "unknown");
  }
  const duplicate = requestCallerObservations(request({ "user-agent": "curl/1", referer: "https://github.com" }, undefined,
    ["User-Agent", "curl/1", "user-agent", "Wget", "Referer", "https://github.com", "referer", "https://claude.ai"]));
  assert.equal(duplicate.userAgentState, "invalid");
  assert.equal(duplicate.refererState, "invalid");
  const decoded = decodePaidSuccessEvidence(historicalV1Row({ v: 2, userAgentState: "declared", clientFamily: "independent",
    userAgentPrefix: "secret@private.example", refererState: "allowlisted", refererHost: "alice.github.io",
    signatureState: "verified", signatureAgentHost: "https://secret.example", sourceExtra: "secret-value" }));
  assert.equal(decoded.payerClass, "unclassified");
  assert.equal(decoded.clientFamily, "unknown");
  assert.equal(decoded.userAgentPrefix, null);
  assert.equal(decoded.refererHost, null);
  assert.equal(decoded.signatureState, "invalid");
  assert.doesNotMatch(JSON.stringify(decoded), /secret|alice|sourceExtra/);
  const legacy = decodePaidSuccessEvidence(historicalV1Row({ userAgentPrefix: "curl", userAgentState: "declared", refererHost: "github.com" }));
  assert.equal(legacy.refererState, null);
  assert.equal(legacy.userAgentState, null);
  assert.equal(legacy.signatureVerification, null);
});

test("dictionary and legacy Structured Fields parse without identity, network or key access", () => {
  const dictionary = inspect({ "signature-agent": 'g="https://github.com/keys?nonce=private-key-directory"' });
  assert.equal(dictionary.signatureState, "parsed_unverified");
  assert.equal(dictionary.signatureProfile, "wg-01-dictionary");
  assert.equal(dictionary.signatureVerification, "unsupported");
  assert.equal(dictionary.signatureAgentHost, "github.com");
  assert.doesNotMatch(JSON.stringify(dictionary), /nonce|private-key|https/);
  const legacy = inspect({ "signature-agent": ' "https://claude.ai/keys"' });
  assert.equal(legacy.signatureProfile, "legacy-sf-string");
  assert.equal(legacy.signatureVerification, "unsupported");

  const agent = 'g="https://github.com/a,b", c="https://github.com/other"';
  const timed = (label, created = EPOCH_S - 1, expires = EPOCH_S + 60, rest = "") =>
    label + '=("@authority" "signature-agent";key="' + label + '");keyid="private-keyid";created=' + created
      + ';expires=' + expires + ';nonce="private-nonce";tag="web-bot-auth";alg="ed25519"' + rest;
  const valid = { "signature-agent": agent, "signature-input": timed("g") + ", " + timed("c"), signature: "g=:AQID:, c=:BAUG:" };
  const parsed = inspect(valid);
  assert.equal(parsed.signatureAlgorithm, "ed25519");
  assert.equal(parsed.signatureVerification, "unsupported");
  assert.equal(parsed.signatureAgentHost, "github.com");
  assert.doesNotMatch(JSON.stringify(parsed), /AQID|private-nonce|private-keyid|"g"|"c"/);
  const pairedLegacy = inspect({ "signature-agent": ' "https://claude.ai/keys"', "signature-input": timed("g").replace(';key="g"', ""), signature: "g=:AQID:" });
  assert.equal(pairedLegacy.signatureProfile, "legacy-sf-string");
  assert.equal(pairedLegacy.signatureAlgorithm, "ed25519");
  assert.equal(pairedLegacy.signatureVerification, "unsupported");
  for (const headers of [
    { ...valid, "signature-agent": 'g="https://github.com", g="https://github.com"' },
    { ...valid, signature: "g=:AQID:, g=:BAUG:" },
    { ...valid, "signature-agent": 'g="https://github.com"', "signature-input": timed("g", EPOCH_S - 60, EPOCH_S), signature: "g=:AQID:" },
    { ...valid, "signature-input": timed("unbound") + ", " + timed("c") },
    { ...valid, "signature-input": valid["signature-input"].replaceAll("@authority", "@path") },
    { ...valid, "signature-input": valid["signature-input"].replaceAll("web-bot-auth", "other") },
    { ...valid, "signature-input": valid["signature-input"].replaceAll("ed25519", "unknown-algorithm") },
    { ...valid, "signature-agent": 'g="https://169.254.169.254/never-fetch"' },
  ]) assert.equal(inspect(headers).signatureState, "invalid");
  assert.equal(inspect({ "signature-agent": 'g="https://unowned.example.org/redirection"' }).signatureAgentState, "unknown");
  assert.equal(inspect(valid).signatureState, "parsed_unverified"); // Recovers after refusals.
  const sail = inspect({ "user-agent": "Claude-Agent/1 (+https://claude.com/never-use-this-url)" });
  assert.equal(sail.sailVerification, "unsupported");
  assert.equal(sail.signatureState, "absent");
  assert.doesNotMatch(JSON.stringify(sail), /never-use/);
  const browser = inspect({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (compatible; Claude-Agent/1.0) Chrome/154.0 Safari/537.36" });
  assert.equal(browser.userAgentPrefix, "Mozilla");
  assert.equal(browser.sailVerification, "unsupported");
});

test("enrolled overwrite and cached ranges keep transport peer and published roles separate", () => {
  const ingress = createAttributionIngress({ policy, ranges: cut(), now: NOW });
  const client = request({ "cdn-client-ip": "198.51.100.31", "x-forwarded-for": "203.0.113.89" });
  const passed = ingress.observe(client, "GPTBot", NOW);
  assert.deepEqual(passed, {
    ingressProof: "enrolled_proxy", rangeProvider: "openai", rangeRole: "training", rangeProof: "role_range",
    rangeSource: "GPTBot", rangeReceivedAt: since(-1000), declaredRoleRelation: "matched",
  });
  assert.doesNotMatch(JSON.stringify(passed), /192\.0\.2|198\.51\.100|203\.0\.113|fixture-overwrite/);
  const absent = ingress.observe(request({ "x-forwarded-for": "198.51.100.31", forwarded: "for=198.51.100.31" }), "GPTBot", NOW);
  assert.equal(absent.ingressProof, "unknown");
  assert.equal(absent.rangeProvider, null);
  const spoof = ingress.observe(request({ "cdn-client-ip": "198.51.100.31", "x-forwarded-for": "198.51.100.31" }, "192.0.3.1"), "GPTBot", NOW);
  assert.equal(spoof.ingressProof, "transport_peer");
  assert.equal(spoof.rangeProvider, null);
  const direct = ingress.observe(request({ forwarded: "for=203.0.113.1" }, "198.51.100.31"), "Claude-User", NOW);
  assert.equal(direct.ingressProof, "transport_peer");
  assert.equal(direct.declaredRoleRelation, "mismatch");
  assert.equal(direct.rangeProvider, "openai");
  const shared = ingress.observe(request({ "cdn-client-ip": "203.0.113.89" }), "Claude-User", NOW);
  assert.equal(shared.rangeProof, "organization_range");
  assert.equal(shared.rangeRole, null);
  assert.equal(shared.declaredRoleRelation, "unknown");
  assert.deepEqual(safeIngressObservation(shared), shared);
  const typedUnknown = ingress.observe(request({ "cdn-client-ip": ["198.51.100.31", "198.51.100.32"] }), "GPTBot", NOW);
  assert.equal(typedUnknown.rangeProvider, null);

  for (const bad of [null, cut(since(1000)), cut(since(-week - 1)), cut(since(0), []),
    cut(since(0), [{ ...openai, cidrs: ["198.51.100.0/24", "bad/88"] }]),
    cut(since(0), [{ ...openai, url: "https://unowned.example.org/redirect" }])]) {
    assert.equal(ingress.updateRanges(bad, NOW), false);
    assert.equal(ingress.observe(client, "GPTBot", NOW).rangeReceivedAt, since(-1000));
  }
  assert.equal(ingress.observe(client, "GPTBot", NOW + week).rangeProof, "unknown");
  assert.equal(ingress.updateRanges(cut(since(week), [openai]), NOW + week), true);
  assert.equal(ingress.observe(client, "GPTBot", NOW + week).rangeProof, "role_range");
  assert.equal(ingress.observe(client, "GPTBot", NOW + week).rangeReceivedAt, since(week));
});

test("normal startup receiver accepts only an owned configured capture and falls back without one", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "gateway-capture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshot = path.join(dir, "crawler-ranges.json");
  const req = request({ "cdn-client-ip": "198.51.100.31" });
  const observe = options => installedAttributionIngress(options).observe(req, "GPTBot");
  assert.equal(observe({ snapshot, policyJson: JSON.stringify(policy) }).rangeProof, "unknown");
  await writeFile(snapshot, JSON.stringify(cut(new Date(Date.now() - 1000).toISOString())));
  assert.equal(observe({ snapshot, policyJson: JSON.stringify(policy) }).rangeProof, "role_range");
  assert.equal(observe({ snapshot, policyJson: "{}" }).rangeProof, "unknown");
  const alias = path.join(dir, "alias.json");
  await symlink(snapshot, alias);
  assert.equal(observe({ snapshot: alias, policyJson: JSON.stringify(policy) }).rangeProof, "unknown");
});
