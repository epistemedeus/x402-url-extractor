import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Challenge, Credential } from "mppx";
import {
  issueCallerResultFeedbackToken,
  readCallerResultFeedbackToken,
} from "./caller-result-feedback.mjs";
import { callerResultFeedbackPublicContract } from "./caller-result-client/src/contract.mjs";
import { declareDiscoveryContract } from "./discovery-contract.mjs";

import { evaluateMcpTypedTelemetryOutcome } from "./mcp-typed-telemetry-producer.mjs";
import {
  adaptMcpTypedDecisionToCommerceEvent,
  classifyAgentDiscoverySource,
  classifyDeclaredAgentDiscoverySource,
  classifyCommerceDiscoverySourceSplit,
  classifyCommerceResult,
  classifyCommerceRoute,
  classifyExtractBatchRequestConstruction,
  classifyPaymentFailure,
  classifyPaymentFailureCode,
  COMMERCE_COVERAGE_COMPLETE,
  COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
  COMMERCE_INTEGRITY_OK,
  COMMERCE_PROSPECTIVE_SEGMENT_COUNT,
  COMMERCE_INTEGRITY_SOURCE_LOCAL_DRIFT,
  COMMERCE_INTEGRITY_UNUSABLE_RECORDS,
  conservativeRetainedUtcBounds,
  createCommerceTelemetry,
  describeRetentionCoverage,
  digestMcpTypedAttributionMarker,
  drainCommerceTelemetryForShutdown,
  RARE_FUNNEL_CAPTURE_VERSION,
  RARE_FUNNEL_EVIDENCE_SCHEMA,
  RARE_FUNNEL_RESET_POLICY,
  isCanonicalMcpTypedCommerceEvent,
  isSemanticUnmatched,
  listDeclaredAgentDiscoverySources,
  metricCoverageStatus,
  normalizeCommercePayerClasses,
  sanitizeSettlementSourceDeliveryAttribution,
} from "./commerce-events.mjs";

declareDiscoveryContract({
  routeKey: "GET /extract",
  input: { url: "https://example.com" },
  inputSchema: {
    type: "object",
    properties: { url: { type: "string" } },
    required: ["url"],
  },
  output: { example: { ok: true } },
  outputSchema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  },
});

declareDiscoveryContract({
  routeKey: "GET /distribution/agent-surface-budget-audit",
  input: { origin: "https://agents.example" },
  inputSchema: {
    type: "object",
    properties: { origin: { type: "string" } },
    required: ["origin"],
  },
  output: { example: { ok: true, decision: "optimize" } },
  outputSchema: {
    type: "object",
    properties: { ok: { type: "boolean" }, decision: { type: "string" } },
    required: ["ok"],
  },
});

declareDiscoveryContract({
  routeKey: "GET /deep-audit",
  input: { api_token: "example-placeholder" },
  inputSchema: {
    type: "object",
    properties: { api_token: { type: "string" } },
    required: ["api_token"],
  },
  output: { example: { ok: true, summary: { aiReadinessScore: 75, grade: "B" } } },
  outputSchema: {
    type: "object",
    properties: { ok: { type: "boolean" }, summary: { type: "object",
      properties: { aiReadinessScore: { type: "integer" }, grade: { type: "string" } },
    } },
    required: ["ok"],
  },
});

test("agent discovery sources reduce user agents to controlled labels", () => {
  assert.equal(classifyAgentDiscoverySource("Agent402/1.0"), "agent402");
  assert.equal(classifyAgentDiscoverySource("Coinbase CDP x402 Bazaar Indexer"), "coinbase-bazaar");
  assert.equal(classifyAgentDiscoverySource("Circle x402 Agent Marketplace"), "circle-agent-marketplace");
  assert.equal(classifyAgentDiscoverySource("ModelContextProtocol MCP-Registry/1.0"), "mcp-registry");
  assert.equal(classifyAgentDiscoverySource("Smithery crawler"), "smithery");
  assert.equal(classifyAgentDiscoverySource("Glama MCP Connector Indexer"), "glama");
  assert.equal(classifyAgentDiscoverySource("compatible; OAI-SearchBot/1.4"), "openai-search");
  assert.equal(classifyAgentDiscoverySource("compatible; ChatGPT-User/1.0"), "openai-user");
  assert.equal(classifyAgentDiscoverySource("compatible; GPTBot/1.4"), "openai-training");
  assert.equal(classifyAgentDiscoverySource("Claude-SearchBot/1.0"), "anthropic-search");
  assert.equal(classifyAgentDiscoverySource("Claude-User/1.0"), "anthropic-user");
  assert.equal(classifyAgentDiscoverySource("ClaudeBot/1.0"), "anthropic-training");
  assert.equal(classifyAgentDiscoverySource("compatible; PerplexityBot/1.0"), "perplexity-search");
  assert.equal(classifyAgentDiscoverySource("compatible; Perplexity-User/1.0"), "perplexity-user");
  assert.equal(classifyAgentDiscoverySource("Google-CloudVertexBot/1.0"), "google-vertex-agent");
  assert.equal(classifyAgentDiscoverySource("Google-Extended"), null);
  assert.equal(classifyAgentDiscoverySource("OAI-AdsBot/1.0"), "generic-agent-indexer");
  assert.equal(classifyAgentDiscoverySource("myGPTBotClone/1.0"), "generic-agent-indexer");
  assert.equal(classifyAgentDiscoverySource("ExampleBot/1.0"), "generic-agent-indexer");
  assert.equal(classifyAgentDiscoverySource("Mozilla/5.0"), null);
  assert.equal(classifyDeclaredAgentDiscoverySource("agent-skills-v1"), "agent-skills");
  assert.equal(classifyDeclaredAgentDiscoverySource(" AGENT-SKILLS-V1 "), "agent-skills");
  assert.equal(classifyDeclaredAgentDiscoverySource("agentictrade-v1"), "agentictrade");
  assert.equal(classifyDeclaredAgentDiscoverySource(" AGENTICTRADE-V1 "), "agentictrade");
  assert.equal(classifyDeclaredAgentDiscoverySource("agentverse-a2a-v1"), "agentverse");
  assert.equal(classifyDeclaredAgentDiscoverySource(" AGENTVERSE-A2A-V1 "), "agentverse");
  assert.equal(classifyDeclaredAgentDiscoverySource("aws-agentcore-v1"), "aws-agentcore");
  assert.equal(classifyDeclaredAgentDiscoverySource(" AWS-AGENTCORE-V1 "), "aws-agentcore");
  assert.equal(classifyDeclaredAgentDiscoverySource("agentcash-v1"), "agentcash");
  assert.equal(classifyDeclaredAgentDiscoverySource(" AGENTCASH-V1 "), "agentcash");
  assert.equal(classifyDeclaredAgentDiscoverySource("claude-code-marketplace-v1"), "claude-code-marketplace");
  assert.equal(classifyDeclaredAgentDiscoverySource(" CLAUDE-CODE-MARKETPLACE-V1 "), "claude-code-marketplace");
  assert.equal(classifyDeclaredAgentDiscoverySource("goose-native-v1"), "goose-native");
  assert.equal(classifyDeclaredAgentDiscoverySource(" GOOSE-NATIVE-V1 "), "goose-native");
  assert.equal(classifyDeclaredAgentDiscoverySource("unknown-client"), null);
  assert.deepEqual(classifyCommerceDiscoverySourceSplit({
    declaredHeader: "agent-skills",
    observed: "agent402",
  }), {
    declaredAgentDiscoverySource: "agent-skills",
    observedAgentDiscoverySource: "agent402",
    discoverySourceKind: "declared_header",
    agentDiscoverySource: "agent-skills",
  });
  assert.deepEqual(listDeclaredAgentDiscoverySources(), [
    { value: "agent-skills-v1", source: "agent-skills" },
    { value: "agentictrade-v1", source: "agentictrade" },
    { value: "agentverse-a2a-v1", source: "agentverse" },
    { value: "aws-agentcore-v1", source: "aws-agentcore" },
    { value: "agentcash-v1", source: "agentcash" },
    { value: "claude-code-marketplace-v1", source: "claude-code-marketplace" },
    { value: "goose-native-v1", source: "goose-native" },
  ]);
});

test("published Claude and Goose declared sources retain on HTTP without becoming demand", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-runtime-source-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    agentSourceDetailSince: "2020-01-01T00:00:00.000Z",
  });

  function run({ declaredSource, ip, requestPath = "/extract", status = 402, userAgent = "curl/8.0" }) {
    const listeners = new Map();
    const req = {
      path: requestPath,
      url: requestPath === "/extract" ? "/extract?url=https%3A%2F%2Fexample.com" : requestPath,
      method: "GET",
      headers: {
        "user-agent": userAgent,
        "x-samedaydesk-agent-source": declaredSource,
      },
      query: requestPath === "/extract" ? { url: "https://example.com" } : {},
      ip,
      socket: {},
    };
    const res = {
      statusCode: status,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  run({ declaredSource: "claude-code-marketplace-v1", ip: "203.0.113.21" });
  run({ declaredSource: " CLAUDE-CODE-MARKETPLACE-V1 ", ip: "203.0.113.21" });
  run({ declaredSource: "goose-native-v1", ip: "203.0.113.22" });
  run({
    declaredSource: "goose-native-v1",
    ip: "203.0.113.23",
    requestPath: "/openapi.json",
    status: 200,
  });
  await telemetry.flush();

  const stored = (await readFile(path.join(dataDir, "commerce-events.ndjson"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(stored.length, 4);
  assert.equal(stored[0].declaredAgentDiscoverySource, "claude-code-marketplace");
  assert.equal(stored[0].agentDiscoverySource, "claude-code-marketplace");
  assert.equal(stored[0].discoverySourceKind, "declared_header");
  assert.equal(stored[0].originClass, "crawler");
  assert.equal(stored[2].declaredAgentDiscoverySource, "goose-native");
  assert.equal(stored[2].discoverySourceKind, "declared_header");
  for (const row of stored) {
    assert.equal(JSON.stringify(row).includes("claude-code-marketplace-v1"), false);
    assert.equal(JSON.stringify(row).includes("goose-native-v1"), false);
  }

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoveryBySource["claude-code-marketplace"], 2);
  assert.equal(snapshot.agentDiscoveryBySource["goose-native"], 2);
  assert.equal(snapshot.agentChallengeBySource["claude-code-marketplace"], 2);
  assert.equal(snapshot.agentChallengeBySource["goose-native"], 1);
  assert.equal(snapshot.agentSourceFunnel["claude-code-marketplace"].paidSuccesses, 0);
  assert.equal(snapshot.agentSourceFunnel["claude-code-marketplace"].independentPaidSuccesses, 0);
  assert.equal(snapshot.agentSourceFunnel["goose-native"].independentPaidSuccessActors, 0);
  assert.equal(JSON.stringify(snapshot).includes("claude-code-marketplace-v1"), false);
  assert.equal(JSON.stringify(snapshot).includes("goose-native-v1"), false);
  const coverage = describeRetentionCoverage({
    generatedAtMs: Date.parse(snapshot.generatedAt),
    requestedWindowDays: 1,
    retainedObservationStartMs: Date.parse(stored[0].ts),
    retainedObservationEndMs: Date.parse(stored.at(-1).ts),
    retainedParseableEventCount: stored.length,
    baselines: { requestConstruction: Date.parse("2020-01-01T00:00:00.000Z") },
  });
  assert.equal(coverage.retainedParseableEventCount, 4);
  assert.equal(coverage.integrityStatus, COMMERCE_INTEGRITY_OK);
  await rm(dataDir, { recursive: true, force: true });
});

test("unknown malformed and spoofed declared sources cannot mint ownership", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-runtime-source-hostile-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    internalToken: "test-owner-token-with-at-least-32-bytes",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });

  function run(headers, ip = "203.0.113.40") {
    const listeners = new Map();
    telemetry.middleware({
      path: "/extract",
      url: "/extract?url=https%3A%2F%2Fexample.com",
      method: "GET",
      headers: { "user-agent": "curl/8.0", ...headers },
      query: { url: "https://example.com" },
      ip,
      socket: {},
    }, {
      statusCode: 402,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    }, () => {});
    listeners.get("finish")?.();
  }

  run({ "x-samedaydesk-agent-source": "unknown-runtime-v1" });
  run({ "x-samedaydesk-agent-source": "" });
  run({ "x-samedaydesk-agent-source": "   " });
  run({ "x-samedaydesk-agent-source": "claude-code-marketplace-v1; owner=true" });
  run({ "x-samedaydesk-agent-source": ["claude-code-marketplace-v1", "goose-native-v1"] });
  run({ "x-samedaydesk-agent-source": { source: "claude-code-marketplace-v1" } });
  run({ "x-samedaydesk-agent-source": "independent-customer" });
  run({
    "x-samedaydesk-agent-source": "claude-code-marketplace-v1",
    "x-samedaydesk-internal": "spoofed-not-the-token",
  });
  run({
    "user-agent": "SameDayDesk-Monitor/claimed-not-proven",
    "x-samedaydesk-agent-source": "goose-native-v1",
  });
  await telemetry.flush();

  const stored = (await readFile(path.join(dataDir, "commerce-events.ndjson"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(stored.length, 9);
  for (const row of stored.slice(0, 7)) {
    assert.equal(row.declaredAgentDiscoverySource, null);
    assert.equal(row.discoverySourceKind, "none");
    assert.equal(row.originClass, "external");
  }
  assert.equal(stored[7].declaredAgentDiscoverySource, "claude-code-marketplace");
  assert.equal(stored[7].originClass, "crawler");
  assert.equal(stored[8].declaredAgentDiscoverySource, "goose-native");
  assert.equal(stored[8].originClass, "owner_monitor");
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoveryBySource["claude-code-marketplace"], 1);
  assert.equal(snapshot.agentDiscoveryBySource["goose-native"], undefined);
  assert.equal(snapshot.agentSourceFunnel["claude-code-marketplace"].independentPaidSuccesses, 0);
  const encoded = JSON.stringify({ stored, snapshot });
  assert.equal(encoded.includes("test-owner-token-with-at-least-32-bytes"), false);
  assert.equal(encoded.includes("spoofed-not-the-token"), false);
  assert.equal(encoded.includes("claimed-not-proven"), false);
  assert.equal(encoded.includes("independent-customer"), false);
  for (const row of stored) {
    const attribution = sanitizeSettlementSourceDeliveryAttribution(row);
    assert.equal(attribution.originVerification, "unverified");
    assert.equal(attribution.discoverySourceVerification, "unverified");
    assert.equal(attribution.customerDemand, "unknown");
    assert.equal(attribution.buyerValidOutput, "unknown");
  }
  await rm(dataDir, { recursive: true, force: true });
});

test("declared AgenticTrade handoff enters the paid-route funnel without exposing the source token", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-agentictrade-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    agentSourceDetailSince: "2020-01-01T00:00:00.000Z",
  });
  const listeners = new Map();
  const req = {
    path: "/commerce/payment-offer-preflight",
    url: "/commerce/payment-offer-preflight?url=https%3A%2F%2Fexample.com",
    method: "GET",
    headers: {
      "user-agent": "curl/8.0",
      "x-samedaydesk-agent-source": "agentictrade-v1",
    },
    query: { url: "https://example.com" },
    ip: "203.0.113.90",
    socket: {},
  };
  const res = {
    statusCode: 402,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  };
  telemetry.middleware(req, res, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoveryBySource.agentictrade, 1);
  assert.equal(snapshot.agentChallengeBySource.agentictrade, 1);
  assert.equal(snapshot.agentSourceFunnel.agentictrade.challengeActors, 1);
  assert.equal(JSON.stringify(snapshot).includes("agentictrade-v1"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("constructed request telemetry is prospective, contract-derived, aggregate, and value-free", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-constructed-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
  });

  function run({ query, ip }) {
    const listeners = new Map();
    const req = {
      path: "/extract",
      url: "/extract",
      method: "GET",
      headers: {
        "user-agent": "Agent402/1.0",
      },
      query,
      ip,
      socket: {},
    };
    const res = {
      statusCode: 402,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  run({ query: {}, ip: "203.0.113.91" });
  run({ query: { url: "" }, ip: "203.0.113.94" });
  run({ query: { url: "https://private.example/path?secret=do-not-publish" }, ip: "203.0.113.92" });
  run({ query: { url: "https://private.example/other" }, ip: "203.0.113.93" });
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.constructedRequestEvents, 2);
  assert.equal(snapshot.constructedRequestActors, 2);
  assert.equal(snapshot.repeatConstructedRequestActors, 0);
  assert.deepEqual({ ...snapshot.constructedRequestBySource }, { agent402: 2 });
  assert.deepEqual(snapshot.constructedRequestActorsBySource, { agent402: 2 });
  assert.deepEqual(snapshot.repeatConstructedRequestActorsBySource, { agent402: 0 });
  assert.deepEqual({ ...snapshot.constructedRequestByRoute }, { "/extract": 2 });
  assert.equal(Object.hasOwn(snapshot, "constructedRequestBySourceRoute"), false);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("private.example"), false);
  assert.equal(serialized.includes("do-not-publish"), false);
  assert.equal(serialized.includes("203.0.113.92"), false);
  assert.match(snapshot.requestConstructionPolicy, /non-empty scalar/);
  assert.match(snapshot.requestConstructionPolicy, /neither input validity, buyer intent, payment authorization, settlement, nor demand/);
  await rm(dataDir, { recursive: true, force: true });
});

test("provider user fetchers enter the prospective source-quality cohort", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-provider-sources-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    agentSourceDetailSince: "2020-01-01T00:00:00.000Z",
  });

  function run({ userAgent, requestPath, status, ip }) {
    const listeners = new Map();
    const req = {
      path: requestPath,
      url: requestPath,
      method: "GET",
      headers: { "user-agent": userAgent },
      query: {},
      ip,
      socket: {},
    };
    const res = {
      statusCode: status,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  run({
    userAgent: "Mozilla/5.0 compatible; ChatGPT-User/1.0",
    requestPath: "/openapi.json",
    status: 200,
    ip: "203.0.113.80",
  });
  run({
    userAgent: "Mozilla/5.0 compatible; ChatGPT-User/1.0",
    requestPath: "/extract",
    status: 402,
    ip: "203.0.113.80",
  });
  run({
    userAgent: "Claude-User/1.0",
    requestPath: "/openapi.json",
    status: 200,
    ip: "203.0.113.81",
  });
  run({
    userAgent: "Perplexity-User/1.0",
    requestPath: "/extract",
    status: 402,
    ip: "203.0.113.82",
  });
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.externalEvents, 0);
  assert.equal(snapshot.agentSourceDetailObservations, 4);
  assert.equal(snapshot.agentSourceDetailActors, 3);
  assert.equal(snapshot.agentSourceDetailFunnel["openai-user"].discoveryActors, 1);
  assert.equal(snapshot.agentSourceDetailFunnel["openai-user"].repeatDiscoveryActors, 1);
  assert.equal(snapshot.agentSourceDetailFunnel["openai-user"].challengeActors, 1);
  assert.equal(snapshot.agentSourceDetailFunnel["anthropic-user"].challengeActors, 0);
  assert.equal(snapshot.agentSourceDetailFunnel["perplexity-user"].challengeActors, 1);
  assert.equal(snapshot.agentSourceDetailFunnel["perplexity-user"].challengeActorRate, 1);
  assert.equal(JSON.stringify(snapshot).includes("ChatGPT-User/1.0"), false);

  await rm(dataDir, { recursive: true, force: true });
});

test("allowlisted declared sources attribute acquisition without becoming demand or storing raw headers", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-agent-skills-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    agentSourceDetailSince: "2020-01-01T00:00:00.000Z",
  });

  function run({ requestPath, status, ip, declaredSource = "agent-skills-v1" }) {
    const listeners = new Map();
    const req = {
      path: requestPath,
      url: requestPath,
      method: "GET",
      headers: {
        "user-agent": "curl/8.0",
        "x-samedaydesk-agent-source": declaredSource,
      },
      query: {},
      ip,
      socket: {},
    };
    const res = {
      statusCode: status,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  run({ requestPath: "/openapi.json", status: 200, ip: "203.0.113.70" });
  run({ requestPath: "/extract", status: 402, ip: "203.0.113.71" });
  run({ requestPath: "/skill.md", status: 200, ip: "203.0.113.70" });
  run({
    requestPath: "/wallet-enrich",
    status: 402,
    ip: "203.0.113.72",
    declaredSource: " AWS-AGENTCORE-V1 ",
  });
  run({
    requestPath: "/wallet-enrich",
    status: 402,
    ip: "203.0.113.73",
    declaredSource: " AGENTCASH-V1 ",
  });
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoveryObservations, 5);
  assert.equal(snapshot.agentDiscoveryBySource["agent-skills"], 3);
  assert.equal(snapshot.agentDiscoveryBySource["aws-agentcore"], 1);
  assert.equal(snapshot.agentDiscoveryBySource.agentcash, 1);
  assert.equal(snapshot.agentPaidRouteObservations, 3);
  assert.equal(snapshot.agentChallengeObservations, 3);
  assert.equal(snapshot.agentChallengeBySource["agent-skills"], 1);
  assert.equal(snapshot.agentChallengeBySource["aws-agentcore"], 1);
  assert.equal(snapshot.agentChallengeBySource.agentcash, 1);
  assert.deepEqual(snapshot.agentSourceFunnel["agent-skills"], {
    discoveryObservations: 3,
    discoveryActors: 2,
    repeatDiscoveryActors: 1,
    paidRouteObservations: 1,
    paidRouteActors: 1,
    repeatPaidRouteActors: 0,
    challengeObservations: 1,
    challengeActors: 1,
    repeatChallengeActors: 0,
    challengeObservationRate: 1,
    challengeActorRate: 1,
    credentialAttemptEvents: 0,
    credentialAttemptActors: 0,
    repeatCredentialAttemptActors: 0,
    challengeConvertedPaidSuccesses: 0,
    challengeConvertedActors: 0,
    challengeActorConversionRate: 0,
    paidSuccesses: 0,
    paidSuccessActors: 0,
    repeatPaidSuccessActors: 0,
    independentPaidSuccesses: 0,
    independentPaidSuccessActors: 0,
  });
  assert.equal(snapshot.agentSourceTaxonomyVersion, "ai-provider-purpose-v1");
  assert.equal(snapshot.agentSourceTaxonomyLabels.length, 9);
  assert.equal(snapshot.agentSourceDetailObservations, 5);
  assert.equal(snapshot.agentSourceDetailActors, 4);
  assert.deepEqual(
    snapshot.agentSourceDetailFunnel["agent-skills"],
    snapshot.agentSourceFunnel["agent-skills"],
  );
  assert.deepEqual(snapshot.agentSourceFunnel["aws-agentcore"], {
    discoveryObservations: 1,
    discoveryActors: 1,
    repeatDiscoveryActors: 0,
    paidRouteObservations: 1,
    paidRouteActors: 1,
    repeatPaidRouteActors: 0,
    challengeObservations: 1,
    challengeActors: 1,
    repeatChallengeActors: 0,
    challengeObservationRate: 1,
    challengeActorRate: 1,
    credentialAttemptEvents: 0,
    credentialAttemptActors: 0,
    repeatCredentialAttemptActors: 0,
    challengeConvertedPaidSuccesses: 0,
    challengeConvertedActors: 0,
    challengeActorConversionRate: 0,
    paidSuccesses: 0,
    paidSuccessActors: 0,
    repeatPaidSuccessActors: 0,
    independentPaidSuccesses: 0,
    independentPaidSuccessActors: 0,
  });
  assert.equal(snapshot.externalEvents, 0);
  assert.equal(snapshot.agentSourceFunnel.agentcash.challengeActors, 1);
  assert.equal(JSON.stringify(snapshot).includes("agent-skills-v1"), false);
  assert.equal(JSON.stringify(snapshot).includes("aws-agentcore-v1"), false);
  assert.equal(JSON.stringify(snapshot).includes("agentcash-v1"), false);

  await rm(dataDir, { recursive: true, force: true });
});

test("receipt-derived referrals become a controlled acquisition source without retaining the digest", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-receipt-referral-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    agentSourceDetailSince: "2020-01-01T00:00:00.000Z",
  });
  const referral = `r1_${"c".repeat(64)}`;
  const listeners = new Map();
  const req = {
    path: "/commerce/seller-integrity-audit",
    url: `/commerce/seller-integrity-audit?origin=https%3A%2F%2Fseller.example&route=%2Fpaid&referral=${referral}`,
    originalUrl: `/commerce/seller-integrity-audit?origin=https%3A%2F%2Fseller.example&route=%2Fpaid&referral=${referral}`,
    method: "GET",
    headers: { "user-agent": "agent-runtime/1.0" },
    query: { origin: "https://seller.example", route: "/paid", referral },
    ip: "203.0.113.90",
    socket: {},
  };
  const res = {
    statusCode: 402,
    once(name, listener) { listeners.set(name, listener); },
    getHeader(name) {
      if (String(name).toLowerCase() === "payment-required") return "present";
      return undefined;
    },
  };
  telemetry.middleware(req, res, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoveryBySource["declared-receipt-referral"], 1);
  assert.equal(snapshot.agentChallengeBySource["declared-receipt-referral"], 1);
  assert.equal(snapshot.agentSourceFunnel["declared-receipt-referral"].challengeActors, 1);
  assert.equal(JSON.stringify(snapshot).includes(referral), false);

  const raw = await readFile(path.join(dataDir, "commerce-events.ndjson"), "utf8");
  assert.equal(raw.includes(referral), false);
  assert.match(raw, /"queryKeys":\["origin","referral","route"\]/);
  const stored = JSON.parse(raw.trim());
  assert.equal(stored.declaredAgentDiscoverySource, "declared-receipt-referral");
  assert.equal(stored.discoverySourceKind, "declared_receipt_referral");
  assert.equal(stored.observedAgentDiscoverySource, null);
  const attribution = sanitizeSettlementSourceDeliveryAttribution(stored);
  assert.equal(attribution.originVerification, "unverified");
  assert.equal(attribution.discoverySourceVerification, "unverified");
  assert.equal(attribution.buyerValidOutput, "unknown");
  assert.equal(attribution.customerDemand, "unknown");
  await rm(dataDir, { recursive: true, force: true });
});

test("writer stores declared source separately from observed UA and does not verify identity", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-source-split-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });
  const listeners = new Map();
  telemetry.middleware({
    path: "/extract",
    url: "/extract?url=https%3A%2F%2Fexample.com",
    method: "GET",
    headers: {
      "user-agent": "agent402-runtime/1.0",
      "x-samedaydesk-agent-source": "agent-skills-v1",
    },
    query: { url: "https://example.com" },
    ip: "203.0.113.90",
    socket: {},
  }, {
    statusCode: 402,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  }, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const stored = JSON.parse(await readFile(path.join(dataDir, "commerce-events.ndjson"), "utf8"));
  assert.equal(stored.agentDiscoverySource, "agent-skills");
  assert.equal(stored.declaredAgentDiscoverySource, "agent-skills");
  assert.equal(stored.observedAgentDiscoverySource, "agent402");
  assert.equal(stored.discoverySourceKind, "declared_header");
  assert.equal(stored.originClass, "crawler");
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(JSON.stringify(snapshot).includes("agent-skills-v1"), false);
  assert.equal(JSON.stringify(snapshot).includes("declaredAgentDiscoverySource"), false);
  assert.equal(snapshot.agentDiscoveryBySource["agent-skills"], 1);
  const attribution = sanitizeSettlementSourceDeliveryAttribution(stored);
  assert.equal(attribution.originClass, "crawler");
  assert.equal(attribution.originVerification, "unverified");
  assert.equal(attribution.declaredDiscoverySource, "agent-skills");
  assert.equal(attribution.observedDiscoverySource, "agent402");
  assert.equal(attribution.discoverySourceKind, "declared_header");
  assert.equal(attribution.discoverySourceVerification, "unverified");
  assert.equal(attribution.buyerValidOutput, "unknown");
  assert.equal(attribution.customerDemand, "unknown");
  assert.equal(attribution.repeatDemand, "unknown");
  await rm(dataDir, { recursive: true, force: true });
});

test("optional invalid source split cannot invalidate core events or change public aggregates", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-source-split-legacy-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    externalSince: "2020-01-01T00:00:00.000Z",
  });
  const ts = "2026-09-07T00:00:00.000Z";
  const legacy = paidSuccessEvent(ts);
  const invalidSplit = {
    ...legacy,
    id: "00000000-0000-4000-8000-000000000002",
    discoverySourceKind: "declared_header",
    declaredAgentDiscoverySource: "independent-customer",
    observedAgentDiscoverySource: null,
  };
  await writeFile(
    path.join(dataDir, "commerce-events.ndjson"),
    `${JSON.stringify(legacy)}\n${JSON.stringify(invalidSplit)}\n`,
  );
  const snapshot = await telemetry.snapshot({ days: 365 });
  assert.equal(snapshot.byResult.paid_success, 2);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(JSON.stringify(snapshot).includes("independent-customer"), false);
  assert.equal(sanitizeSettlementSourceDeliveryAttribution(legacy).discoverySourceKind, "unknown");
  assert.equal(sanitizeSettlementSourceDeliveryAttribution(legacy).collapsedDiscoverySource, "openai-user");
  assert.equal(sanitizeSettlementSourceDeliveryAttribution(legacy).discoverySourceVerification, "unknown");
  assert.equal(sanitizeSettlementSourceDeliveryAttribution(invalidSplit), null);
  await rm(dataDir, { recursive: true, force: true });
});


test("payer classification policy validates controlled explicit labels", () => {
  const classes = normalizeCommercePayerClasses([
    { address: "0x1111111111111111111111111111111111111111", class: "validation" },
  ]);
  assert.equal(classes.get("0x1111111111111111111111111111111111111111"), "validation");
  assert.throws(() => normalizeCommercePayerClasses("not json"), /valid JSON/);
  assert.throws(() => normalizeCommercePayerClasses([{ address: "0x1234", class: "independent" }]), /address is invalid/);
  assert.throws(() => normalizeCommercePayerClasses([{ address: "0x1111111111111111111111111111111111111111", class: "organic" }]), /class is invalid/);
});

test("route classification preserves useful intent without recording opaque path values", () => {
  assert.deepEqual(classifyCommerceRoute("/defi/morpho-position"), {
    route: "/defi/morpho-position",
    kind: "paid",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/platforms/gofrantic"), {
    route: "/platforms/:platformId",
    kind: "discovery",
    matched: true,
  });
  assert.equal(classifyCommerceRoute("/morpho/0x4352cc849b33a936ad93bb109afdec1c89653b4f").route, "/morpho/*");
  assert.equal(classifyCommerceRoute("/someone@example.com/private").route, "/:opaque/*");
  assert.equal(classifyCommerceRoute("/integrations/the402/webhook").kind, "excluded");
  assert.equal(classifyCommerceRoute("/.well-known/x402.json").route, "/.well-known/x402");
  assert.equal(classifyCommerceRoute("/api/x402").route, "/.well-known/x402");
  assert.equal(classifyCommerceRoute("/openapi.yaml").route, "/openapi.json");
  assert.equal(classifyCommerceRoute("/swagger.json").route, "/openapi.json");
  assert.equal(classifyCommerceRoute("/SKILL.md").route, "/skill.md");
  assert.deepEqual(classifyCommerceRoute("/.well-known/skills/index.json"), {
    route: "/.well-known/skills/index.json",
    kind: "discovery",
    matched: true,
  });
  assert.equal(classifyCommerceRoute("/.well-known/skills/web-extract/SKILL.md").route, "/.well-known/skills/web-extract/SKILL.md");
  assert.equal(classifyCommerceRoute("/.well-known/skills/unknown/SKILL.md").route, "/:opaque/*");
  assert.equal(classifyCommerceRoute("/api/actions").route, "/api/actions");
  assert.equal(classifyCommerceRoute("/.well-known/agent.json").route, "/.well-known/agent-card.json");
  assert.equal(classifyCommerceRoute("/.well-known/glama.json").route, "/.well-known/glama.json");
  assert.equal(classifyCommerceRoute("/a2a/message:send").route, "/a2a/message:send");
  assert.deepEqual(classifyCommerceRoute("/schemas/wallet-policy-conformance-v1.json"), {
    route: "/schemas/wallet-policy-conformance-v1.json",
    kind: "discovery",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/schemas/stateful-wallet-policy-conformance-v1.json"), {
    route: "/schemas/stateful-wallet-policy-conformance-v1.json",
    kind: "discovery",
    matched: true,
  });
  assert.equal(classifyCommerceRoute("/extract").kind, "paid");
  assert.deepEqual(classifyCommerceRoute("/extract/batch"), {
    route: "/extract/batch",
    kind: "paid",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/extract/other"), {
    route: "/extract/*",
    kind: "unmatched",
    matched: false,
  });
  assert.equal(classifyCommerceRoute("/work/opportunity-preflight").kind, "paid");
  assert.equal(classifyCommerceRoute("/distribution/agent-discoverability-audit").kind, "paid");
  assert.deepEqual(classifyCommerceRoute("/distribution/agent-surface-budget-audit"), {
    route: "/distribution/agent-surface-budget-audit",
    kind: "paid",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/distribution/not-a-catalog-route"), {
    route: "/distribution/*",
    kind: "unmatched",
    matched: false,
  });
  assert.equal(classifyCommerceRoute("/commerce/payment-offer-preflight").kind, "paid");
  assert.equal(classifyCommerceRoute("/commerce/seller-integrity-audit").kind, "paid");
  assert.deepEqual(classifyCommerceRoute("/commerce/seller-repair-diagnosis"), {
    route: "/commerce/seller-repair-diagnosis",
    kind: "unmatched",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/commerce/referral-recheck"), {
    route: "/commerce/referral-recheck",
    kind: "excluded",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/commerce/caller-result-feedback"), {
    route: "/commerce/caller-result-feedback",
    kind: "excluded",
    matched: true,
  });
  assert.equal(classifyCommerceRoute("/commerce/contract-qualified-search").kind, "paid");
  assert.deepEqual(classifyCommerceRoute("/commerce/settlement-proof"), {
    route: "/commerce/settlement-proof",
    kind: "paid",
    matched: true,
  });
  assert.deepEqual(classifyCommerceRoute("/chain/transaction-receipt"), {
    route: "/chain/transaction-receipt",
    kind: "paid",
    matched: true,
  });
  assert.equal(classifyCommerceRoute("/security/wallet-policy-conformance").kind, "paid");
  assert.equal(classifyCommerceRoute("/security/stateful-wallet-policy-conformance").kind, "paid");
  assert.deepEqual(classifyCommerceRoute("/mcp/sse"), {
    route: "/mcp/sse",
    kind: "unmatched",
    matched: false,
  });
  assert.equal(classifyCommerceRoute("/mcp/private-token").route, "/mcp/*");
});

test("paid response classes separate challenge, validation, success, and failure", () => {
  assert.equal(classifyCommerceResult({ kind: "paid", matched: true, paymentPresent: false, status: 402 }), "challenge");
  assert.equal(classifyCommerceResult({ kind: "paid", matched: true, paymentPresent: true, status: 400 }), "validation_failure");
  assert.equal(classifyCommerceResult({ kind: "paid", matched: true, paymentPresent: true, status: 200 }), "paid_success");
  assert.equal(classifyCommerceResult({ kind: "paid", matched: true, paymentPresent: true, replayed: true, status: 200 }), "replay_success");
  assert.equal(classifyCommerceResult({ kind: "paid", matched: true, paymentPresent: true, status: 503 }), "service_failure");
  assert.equal(classifyCommerceResult({ kind: "unmatched", matched: false, paymentPresent: false, status: 404 }), "unmatched");
  assert.equal(classifyCommerceResult({ route: "/mcp", kind: "paid", matched: true, paymentPresent: false, status: 200 }), "protocol_discovery");
});

test("payment failure codes stay bounded and preserve required-input aliases", () => {
  assert.equal(classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: [] }), "missing_required_input");
  assert.equal(classifyPaymentFailureCode({ route: "/enrich", status: 402, queryKeys: ["url"] }), "payment_verification_failed");
  assert.equal(classifyPaymentFailureCode({ route: "/wallet-enrich", status: 402, queryKeys: ["wallet"], error: "authorization signature mismatch" }), "signature_invalid");
  assert.equal(classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: ["url"], error: "extension_echo_mismatch" }), "extension_mismatch");
  assert.equal(classifyPaymentFailureCode({
    route: "/commerce/seller-integrity-audit",
    status: 402,
    queryKeys: ["origin", "route"],
    error: "Facilitator verify failed (400): 'paymentPayload' is invalid: must match one of [x402V2Pay]",
  }), "payment_verification_failed");
  assert.equal(classifyPaymentFailureCode({
    route: "/commerce/seller-integrity-audit",
    status: 402,
    queryKeys: ["origin", "route"],
    error: "Facilitator verify failed (503): upstream temporarily unavailable",
  }), "payment_service_unavailable");
  assert.equal(classifyPaymentFailureCode({ route: "/extract", status: 503, queryKeys: ["url"] }), "payment_service_unavailable");
  assert.equal(classifyPaymentFailureCode({ route: "/extract", status: 200, queryKeys: [] }), null);
});

test("payment failure evidence names the actual bounded selector", () => {
  const cases = [
    [{ route: "/extract", status: 402, queryKeys: [] }, "missing_required_input", "request_shape"],
    [{ route: "/enrich", status: 402, queryKeys: ["url"] }, "payment_verification_failed", "generic_402"],
    [{ route: "/wallet-enrich", status: 402, queryKeys: ["wallet"], error: "authorization signature mismatch" }, "signature_invalid", "verifier_text"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "extension_echo_mismatch" }, "extension_mismatch", "verifier_text"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "no matching payment requirements" }, "payment_terms_mismatch", "verifier_text"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "expired" }, "payment_expired", "verifier_text"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "not valid yet" }, "payment_expired", "verifier_text"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "already used nonce" }, "payment_replay_rejected", "verifier_text"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "insufficient funds" }, "insufficient_funds", "verifier_text"],
    [{
      route: "/commerce/seller-integrity-audit",
      status: 402,
      queryKeys: ["origin", "route"],
      error: "Facilitator verify failed (400): 'paymentPayload' is invalid: must match one of [x402V2Pay]",
    }, "payment_verification_failed", "verifier_text"],
    [{
      route: "/commerce/seller-integrity-audit",
      status: 402,
      queryKeys: ["origin", "route"],
      error: "Facilitator verify failed (503): upstream temporarily unavailable",
    }, "payment_service_unavailable", "verifier_text"],
    [{ route: "/extract", status: 503, queryKeys: ["url"] }, "payment_service_unavailable", "http_status"],
    [{ route: "/extract", status: 502, queryKeys: ["url"] }, "payment_service_unavailable", "http_status"],
    [{ route: "/extract", status: 409, queryKeys: ["url"] }, "request_binding_conflict", "http_status"],
    [{ route: "/extract", status: 400, queryKeys: ["url"] }, "application_validation_failed", "http_status"],
    [{ route: "/extract", status: 402, queryKeys: ["url"], error: "unrecognized facilitator phrase" }, "payment_verification_failed", "generic_402"],
    [{ route: "/extract", status: 200, queryKeys: ["url"] }, null, null],
  ];
  for (const [input, code, evidence] of cases) {
    assert.equal(classifyPaymentFailureCode(input), code, JSON.stringify(input));
    assert.deepEqual(classifyPaymentFailure(input), { code, evidence });
  }

});

function evidenceTestResponse({ statusCode = 200, headers = {}, locals = {} } = {}) {
  const listeners = new Map();
  const output = [];
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const append = (chunk, encoding) => {
    if (chunk === undefined || chunk === null) return;
    if (typeof chunk === "string") {
      output.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined));
    } else if (Buffer.isBuffer(chunk) || ArrayBuffer.isView(chunk)) {
      output.push(Buffer.from(chunk));
    }
  };
  return {
    statusCode,
    locals,
    output,
    once(name, listener) { listeners.set(name, listener); },
    getHeader(name) { return normalizedHeaders[String(name).toLowerCase()]; },
    write(chunk, encoding, callback) {
      append(chunk, encoding);
      const done = typeof encoding === "function" ? encoding : callback;
      done?.();
      return true;
    },
    end(chunk, encoding, callback) {
      append(chunk, encoding);
      const done = typeof encoding === "function" ? encoding : callback;
      done?.();
      return this;
    },
    finish() { listeners.get("finish")?.(); },
  };
}

function emitEvidenceTestResponse(telemetry, {
  requestPath = "/extract",
  originalUrl = requestPath,
  method = "GET",
  headers = {},
  query = {},
  rawBody,
  ip = "203.0.113.240",
  statusCode = 200,
  responseHeaders = {},
  responseChunks = [Buffer.alloc(0)],
  locals = null,
  afterSnapshot = () => {},
} = {}) {
  const runtimeLocals = locals || {
    samedaydeskPayment: {
      protocol: ["payment-signature", "x-payment", "x-payment-signature"]
        .some((name) => Boolean(headers[name]))
        ? "x402"
        : "mpp",
    },
  };
  const req = {
    path: requestPath,
    url: originalUrl,
    originalUrl,
    method,
    headers,
    query,
    rawBody,
    ip,
    socket: {},
  };
  const res = evidenceTestResponse({ statusCode, headers: responseHeaders, locals: runtimeLocals });
  let nextRuns = 0;
  telemetry.middleware(req, res, () => { nextRuns += 1; });
  afterSnapshot(req);
  for (const chunk of responseChunks.slice(0, -1)) res.write(chunk);
  res.end(responseChunks.at(-1));
  res.finish();
  return { req, res, nextRuns, output: Buffer.concat(res.output) };
}

async function readPaidEvidenceRows(telemetry) {
  const raw = await readFile(telemetry.paths.paidEvidencePath, "utf8").catch((error) => (
    error?.code === "ENOENT" ? "" : Promise.reject(error)
  ));
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function readRareFunnelRows(telemetry) {
  const rawCurrent = await readFile(telemetry.paths.rareFunnelPath, "utf8").catch((error) => (
    error?.code === "ENOENT" ? "" : Promise.reject(error)
  ));
  const rawRotated = await readFile(telemetry.paths.rareFunnelRotatedPath, "utf8").catch((error) => (
    error?.code === "ENOENT" ? "" : Promise.reject(error)
  ));
  const byId = new Map();
  for (const line of `${rawRotated}\n${rawCurrent}`.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    if (!byId.has(parsed.id)) byId.set(parsed.id, parsed);
  }
  return [...byId.values()];
}

test("private paid-success evidence records exact x402 and MPP HTTP attribution", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-protocols-"));
  const x402Payer = "0x1111111111111111111111111111111111111111";
  const mppPayer = "0x2222222222222222222222222222222222222222";
  const x402Credential = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "5000",
      asset: "0x3333333333333333333333333333333333333333",
      payTo: "0x4444444444444444444444444444444444444444",
    },
    payload: { authorization: { from: x402Payer } },
  })).toString("base64");
  const mppChallenge = Challenge.Schema.parse({
    id: "ch_paid_evidence_012345",
    realm: "agents.samedaydesk.com",
    method: "evm",
    intent: "charge",
    opaque: "cGFpZC1ldmlkZW5jZS1vcGFxdWU",
    request: {
      methodDetails: { chainId: 8453 },
      amount: "5000",
      currency: "0x3333333333333333333333333333333333333333",
      recipient: "0x4444444444444444444444444444444444444444",
    },
  });
  const mppCredential = Credential.serialize({
    challenge: mppChallenge,
    payload: {
      from: mppPayer,
      to: "0x4444444444444444444444444444444444444444",
      value: "5000",
    },
  });
  const x402Reference = `0x${"a1".repeat(32)}`;
  const mppReference = `0x${"b2".repeat(32)}`;
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "paid-evidence-protocol-secret",
    payerClasses: [
      { address: x402Payer, class: "independent" },
      { address: mppPayer, class: "validation" },
    ],
  });

  const x402Output = Buffer.from("x402-output-private");
  const x402Call = emitEvidenceTestResponse(telemetry, {
    originalUrl: "/extract?url=https%3A%2F%2Fprivate.example%2Fraw-query-secret",
    headers: {
      "payment-signature": x402Credential,
      "user-agent": "x402-fetch/1.0 (private-x402-agent)",
      referer: "https://github.com/synthetic-initial-path",
      "x-samedaydesk-agent-source": "agentictrade-v1",
    },
    afterSnapshot(req) {
      req.headers["user-agent"] = "Claude-User/2.0 (mutated-private-agent)";
      req.headers.referer = "https://claude.ai/synthetic-mutated-path";
    },
    query: { url: "https://private.example/raw-query-secret" },
    rawBody: Buffer.from('{"rawBodySecret":"x402-body-private"}'),
    ip: "203.0.113.241",
    responseHeaders: {
      "payment-response": Buffer.from(JSON.stringify({
        success: true,
        transaction: x402Reference,
      })).toString("base64url"),
    },
    responseChunks: [x402Output.subarray(0, 5), x402Output.subarray(5)],
  });
  assert.deepEqual(x402Call.output, x402Output);

  const mppOutput = Buffer.from("mpp-output-private");
  const mppCall = emitEvidenceTestResponse(telemetry, {
    requestPath: "/read",
    originalUrl: "/read?url=https%3A%2F%2Fmpp-private.example%2Fsecret",
    headers: {
      authorization: mppCredential,
      "user-agent": "private-mpp-agent/1.0",
    },
    query: { url: "https://mpp-private.example/secret" },
    rawBody: Buffer.alloc(0),
    ip: "203.0.113.242",
    responseHeaders: {
      "payment-receipt": Buffer.from(JSON.stringify({
        status: "success",
        reference: mppReference,
      })).toString("base64url"),
    },
    responseChunks: [mppOutput],
    locals: { samedaydeskPayment: { protocol: "mpp" } },
  });
  assert.deepEqual(mppCall.output, mppOutput);

  await telemetry.flush();
  const rows = await readPaidEvidenceRows(telemetry);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.paymentProtocol), ["x402", "mpp"]);
  assert.deepEqual(rows.map((row) => row.runtimeAttribution), ["http", "http"]);
  assert.deepEqual(rows.map((row) => row.route), ["/extract", "/read"]);
  assert.deepEqual(rows.map((row) => row.source), ["agentictrade", "mpp-ecosystem"]);
  assert.deepEqual(rows.map((row) => row.payerClass), ["independent", "validation"]);
  assert.equal(rows[0].userAgentPrefix, "x402-fetch");
  assert.equal(rows[0].refererHost, "github.com");
  assert.doesNotMatch(JSON.stringify(rows), /synthetic-(initial|mutated)-path|private-x402-agent|mutated-private-agent/);
  assert.deepEqual(rows.map((row) => row.settlementReference), [x402Reference, mppReference]);
  for (const row of rows) {
    assert.equal(row.v, 2);
    assert.match(row.id, /^[0-9a-f-]{36}$/);
    assert.match(row.requestDigest, /^[0-9a-f]{64}$/);
    assert.match(row.credentialFingerprint, /^[0-9a-f]{64}$/);
    assert.match(row.responseDigest, /^[0-9a-f]{64}$/);
    assert.equal(row.validatorVerdict, "not_checked");
    assert.equal(row.validatorAuthority, "none");
    assert.equal(row.validatorSource, "http_runtime_not_checked");
  }
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(JSON.stringify(snapshot).includes(rows[0].requestDigest), false);
  assert.equal(Object.hasOwn(snapshot, "paidEvidence"), false);
  const storage = await telemetry.storageStatus();
  assert.ok(storage.paidEvidenceBytes > 0);
  assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
  assert.equal((await stat(telemetry.paths.paidEvidencePath)).mode & 0o777, 0o600);
  await rm(dataDir, { recursive: true, force: true });
});

test("paid evidence follows the runtime-selected rail when both credential families are present", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-dual-rail-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-dual-rail-secret" });
  const common = {
    headers: {
      authorization: "Payment mpp-credential-that-must-not-win",
      "payment-signature": "x402-selected-credential",
    },
    rawBody: Buffer.alloc(0),
    responseChunks: [Buffer.from("dual-rail-output")],
    locals: { samedaydeskPayment: { protocol: "x402" } },
  };
  emitEvidenceTestResponse(telemetry, common);
  emitEvidenceTestResponse(telemetry, {
    ...common,
    headers: { ...common.headers, authorization: "Payment different-mpp-credential" },
  });
  emitEvidenceTestResponse(telemetry, {
    ...common,
    headers: { ...common.headers, "payment-signature": "different-x402-credential" },
  });
  await telemetry.flush();

  const [baseline, mppChanged, x402Changed] = await readPaidEvidenceRows(telemetry);
  assert.equal(baseline.paymentProtocol, "x402");
  assert.equal(baseline.credentialFingerprint, mppChanged.credentialFingerprint);
  assert.notEqual(baseline.credentialFingerprint, x402Changed.credentialFingerprint);
  await rm(dataDir, { recursive: true, force: true });
});

test("paid evidence requires a matching runtime-selected rail", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-runtime-rail-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-runtime-rail-secret" });
  const common = {
    headers: { "payment-signature": "runtime-rail-credential" },
    rawBody: Buffer.alloc(0),
    responseChunks: [Buffer.from("runtime-rail-output")],
  };
  emitEvidenceTestResponse(telemetry, { ...common, locals: {} });
  emitEvidenceTestResponse(telemetry, {
    ...common,
    locals: { samedaydeskPayment: { protocol: "mpp" } },
  });
  await telemetry.flush();
  assert.deepEqual(await readPaidEvidenceRows(telemetry), []);
  await rm(dataDir, { recursive: true, force: true });
});

test("paid evidence hashes only body bytes that HTTP transfers", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-bodyless-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-bodyless-secret" });
  const common = {
    headers: { "payment-signature": "bodyless-credential" },
    rawBody: Buffer.alloc(0),
  };
  emitEvidenceTestResponse(telemetry, {
    ...common,
    method: "HEAD",
    responseChunks: [Buffer.from("head-body-suppressed-by-node")],
  });
  emitEvidenceTestResponse(telemetry, {
    ...common,
    statusCode: 204,
    responseChunks: [Buffer.from("status-body-suppressed-by-node")],
  });
  emitEvidenceTestResponse(telemetry, {
    ...common,
    responseChunks: [Buffer.alloc(0)],
  });
  await telemetry.flush();

  const rows = await readPaidEvidenceRows(telemetry);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].responseDigest, rows[2].responseDigest);
  assert.equal(rows[1].responseDigest, rows[2].responseDigest);
  await rm(dataDir, { recursive: true, force: true });
});

test("rejected response chunks invalidate private paid evidence", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-rejected-chunk-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-rejected-chunk-secret" });
  const req = {
    path: "/extract",
    url: "/extract",
    originalUrl: "/extract",
    method: "GET",
    headers: { "payment-signature": "rejected-chunk-credential" },
    query: {},
    rawBody: Buffer.alloc(0),
    ip: "203.0.113.215",
    socket: {},
  };
  const res = evidenceTestResponse({ locals: { samedaydeskPayment: { protocol: "x402" } } });
  const acceptedWrite = res.write;
  res.write = function rejectNonByteViews(chunk) {
    if (chunk instanceof Uint16Array) {
      const error = new TypeError("invalid response chunk");
      error.code = "ERR_INVALID_ARG_TYPE";
      throw error;
    }
    return Reflect.apply(acceptedWrite, this, arguments);
  };
  telemetry.middleware(req, res, () => {});
  assert.throws(
    () => res.write(new Uint16Array([0x1234])),
    (error) => error?.code === "ERR_INVALID_ARG_TYPE",
  );
  res.end(Buffer.from("accepted-after-rejection"));
  res.finish();
  await telemetry.flush();
  assert.deepEqual(await readPaidEvidenceRows(telemetry), []);
  await rm(dataDir, { recursive: true, force: true });
});

test("encoded request bodies fail closed because parser rawBody is post-inflation", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-encoding-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-encoding-secret" });
  const common = {
    headers: {
      "payment-signature": "encoded-body-credential",
      "content-encoding": "gzip",
    },
    rawBody: Buffer.from('{"same":"decompressed-body"}'),
    responseChunks: [Buffer.from("encoded-request-output")],
  };
  emitEvidenceTestResponse(telemetry, common);
  emitEvidenceTestResponse(telemetry, common);
  emitEvidenceTestResponse(telemetry, {
    ...common,
    headers: {
      "payment-signature": "encoded-body-credential",
      "content-encoding": "identity",
    },
  });
  await telemetry.flush();
  const rows = await readPaidEvidenceRows(telemetry);
  assert.equal(rows.length, 1);
  await rm(dataDir, { recursive: true, force: true });
});

test("paid-success evidence digests are deterministic and independently sensitive", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-digests-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-digest-secret" });
  const common = {
    originalUrl: "/extract?url=request-value-alpha",
    headers: { "payment-signature": "credential-value-alpha" },
    rawBody: Buffer.from("body-value-alpha"),
    responseChunks: [Buffer.from("response-"), Buffer.from("value-alpha")],
  };
  emitEvidenceTestResponse(telemetry, common);
  emitEvidenceTestResponse(telemetry, {
    ...common,
    responseChunks: [Buffer.from("response-value-alpha")],
  });
  emitEvidenceTestResponse(telemetry, { ...common, originalUrl: "/extract?url=request-value-beta" });
  emitEvidenceTestResponse(telemetry, { ...common, rawBody: Buffer.from("body-value-beta") });
  emitEvidenceTestResponse(telemetry, { ...common, method: "POST" });
  emitEvidenceTestResponse(telemetry, {
    ...common,
    headers: { "payment-signature": "credential-value-beta" },
  });
  emitEvidenceTestResponse(telemetry, {
    ...common,
    responseChunks: [Buffer.from("response-value-beta")],
  });
  await telemetry.flush();

  const [baseline, repeated, targetChanged, bodyChanged, methodChanged, credentialChanged, responseChanged] =
    await readPaidEvidenceRows(telemetry);
  assert.equal(baseline.requestDigest, repeated.requestDigest);
  assert.equal(baseline.credentialFingerprint, repeated.credentialFingerprint);
  assert.equal(baseline.responseDigest, repeated.responseDigest);
  assert.notEqual(baseline.requestDigest, targetChanged.requestDigest);
  assert.notEqual(baseline.requestDigest, bodyChanged.requestDigest);
  assert.notEqual(baseline.requestDigest, methodChanged.requestDigest);
  assert.equal(baseline.credentialFingerprint, targetChanged.credentialFingerprint);
  assert.equal(baseline.responseDigest, targetChanged.responseDigest);
  assert.notEqual(baseline.credentialFingerprint, credentialChanged.credentialFingerprint);
  assert.equal(baseline.requestDigest, credentialChanged.requestDigest);
  assert.equal(baseline.responseDigest, credentialChanged.responseDigest);
  assert.notEqual(baseline.responseDigest, responseChanged.responseDigest);
  assert.equal(baseline.requestDigest, responseChanged.requestDigest);
  assert.equal(baseline.credentialFingerprint, responseChanged.credentialFingerprint);
  await rm(dataDir, { recursive: true, force: true });
});

test("paid-success evidence serialization contains no supplied raw private values", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-privacy-"));
  const payer = "0x5555555555555555555555555555555555555555";
  const credential = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "5000",
      asset: "0x6666666666666666666666666666666666666666",
      payTo: "0x7777777777777777777777777777777777777777",
    },
    payload: { authorization: { from: payer } },
  })).toString("base64");
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-privacy-secret" });
  const forbidden = [
    "raw-query-value-do-not-store",
    "raw-body-value-do-not-store",
    "raw-output-value-do-not-store",
    "private-user-agent-do-not-store",
    "203.0.113.249",
    payer,
    credential,
    "arbitrary-source-do-not-store",
  ];
  emitEvidenceTestResponse(telemetry, {
    originalUrl: "/extract?url=raw-query-value-do-not-store",
    headers: {
      "payment-signature": credential,
      "user-agent": "private-user-agent-do-not-store",
      "x-samedaydesk-agent-source": "arbitrary-source-do-not-store",
    },
    query: { url: "raw-query-value-do-not-store" },
    rawBody: Buffer.from("raw-body-value-do-not-store"),
    ip: "203.0.113.249",
    responseChunks: [Buffer.from("raw-output-value-do-not-store")],
  });
  await telemetry.flush();
  const serialized = await readFile(telemetry.paths.paidEvidencePath, "utf8");
  for (const value of forbidden) assert.equal(serialized.includes(value), false, `stored ${value}`);
  const [row] = await readPaidEvidenceRows(telemetry);
  assert.equal(row.source, "direct-or-unattributed");
  assert.equal(row.payerClass, "unclassified");
  assert.deepEqual(Object.keys(row).sort(), [
    "clientFamily", "credentialFingerprint", "declaredRoleRelation", "id", "ingressProof", "method", "originClass", "payerClass", "paymentProtocol",
    "rangeProof", "rangeProvider", "rangeReceivedAt", "rangeRole", "rangeSource", "refererHost", "refererState",
    "requestDigest", "requestStartedAt", "responseDigest", "responseFinishedAt", "route",
    "runtimeAttribution", "sailVerification", "settlementReference", "signatureAgentHost", "signatureAgentState", "signatureAlgorithm",
    "signatureProfile", "signatureState", "signatureVerification", "source", "userAgentPrefix", "userAgentState", "v", "validatorAuthority",
    "validatorSource", "validatorVerdict",
  ]);
  await rm(dataDir, { recursive: true, force: true });
});

test("private evidence excludes unpaid, challenge, failure, replay, discovery, and MCP HTTP duplicate rows", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-exclusions-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-exclusion-secret" });
  emitEvidenceTestResponse(telemetry, { statusCode: 402 });
  emitEvidenceTestResponse(telemetry, { statusCode: 200 });
  emitEvidenceTestResponse(telemetry, {
    statusCode: 400,
    headers: { "payment-signature": "failure-credential" },
  });
  emitEvidenceTestResponse(telemetry, {
    statusCode: 503,
    headers: { "payment-signature": "service-failure-credential" },
  });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": "replay-credential" },
    responseHeaders: { "x-payment-replay": "hit" },
  });
  emitEvidenceTestResponse(telemetry, { requestPath: "/mcp", originalUrl: "/mcp" });
  emitEvidenceTestResponse(telemetry, {
    requestPath: "/mcp",
    originalUrl: "/mcp",
    method: "POST",
    headers: { "payment-signature": "mcp-duplicate-credential" },
    rawBody: Buffer.from('{"jsonrpc":"2.0"}'),
  });
  emitEvidenceTestResponse(telemetry, {
    method: "POST",
    statusCode: 200,
    rawBody: Buffer.from("unpaid-post"),
  });
  await telemetry.flush();
  assert.deepEqual(await readPaidEvidenceRows(telemetry), []);
  await rm(dataDir, { recursive: true, force: true });
});

test("private paid evidence survives repeated ordinary traffic rotations", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-rotation-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "paid-evidence-rotation-secret",
    maxBytes: 1,
  });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": "rotation-paid-credential" },
    responseChunks: [Buffer.from("rotation-paid-output")],
  });
  await telemetry.flush();
  const originalEvidence = await readFile(telemetry.paths.paidEvidencePath, "utf8");
  for (let index = 0; index < 3; index += 1) {
    emitEvidenceTestResponse(telemetry, {
      requestPath: "/openapi.json",
      originalUrl: "/openapi.json",
      ip: `203.0.113.${250 + index}`,
      responseChunks: [Buffer.from(`ordinary-${index}`)],
    });
    await telemetry.flush();
  }
  assert.equal(await readFile(telemetry.paths.paidEvidencePath, "utf8"), originalEvidence);
  assert.equal((await readPaidEvidenceRows(telemetry)).length, 1);
  const retainedTraffic = `${await readFile(telemetry.paths.rotatedPath, "utf8")}\n${await readFile(telemetry.paths.currentPath, "utf8")}`;
  assert.equal(retainedTraffic.includes('"result":"paid_success"'), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("durable rare funnel evidence survives ordinary traffic rotations and stream loss", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-rotation-"));
  const rarePaidCredential = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "5000",
      asset: "0x3333333333333333333333333333333333333333",
      payTo: "0x4444444444444444444444444444444444444444",
    },
    payload: { authorization: { from: "0x1111111111111111111111111111111111111111" } },
  })).toString("base64");
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "rare-funnel-rotation-secret",
    maxBytes: 1,
    rareMaxBytes: 1,
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": rarePaidCredential },
    responseChunks: [Buffer.from("rare-paid-output")],
  });
  await telemetry.flush();
  const originalRare = await readFile(telemetry.paths.rareFunnelPath, "utf8");
  for (let index = 0; index < COMMERCE_PROSPECTIVE_SEGMENT_COUNT; index += 1) {
    emitEvidenceTestResponse(telemetry, {
      requestPath: "/openapi.json",
      originalUrl: "/openapi.json",
      ip: `203.0.113.${240 + index}`,
      responseChunks: [Buffer.from(`ordinary-${index}`)],
    });
    await telemetry.flush();
  }
  assert.equal(await readFile(telemetry.paths.rareFunnelPath, "utf8"), originalRare);
  const rareRows = await readRareFunnelRows(telemetry);
  assert.equal(rareRows.length, 1);
  assert.equal(rareRows[0].captureProvenance, "http_middleware");
  assert.equal(rareRows[0].schemaVersion, RARE_FUNNEL_EVIDENCE_SCHEMA);
  assert.equal(rareRows[0].captureVersion, RARE_FUNNEL_CAPTURE_VERSION);
  assert.equal(rareRows[0].usefulness, "unknown");
  const retainedTraffic = `${await readFile(telemetry.paths.rotatedPath, "utf8")}\n${await readFile(telemetry.paths.currentPath, "utf8")}`;
  assert.equal(retainedTraffic.includes('"paymentPresent":true'), false);
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.parseableCredentialAttemptEvents, 0);
  assert.equal(snapshot.durableRareFunnel.parseableCredentialAttemptEvents, 1);
  assert.equal(snapshot.durableRareFunnel.paidSuccessEvents, 1);
  assert.equal(snapshot.durableRareFunnel.resetPolicy, RARE_FUNNEL_RESET_POLICY);
  assert.equal(snapshot.durableRareFunnel.boundaries.noHistoricalBackfill, true);
  assert.equal(snapshot.durableRareFunnel.boundaries.actorHashNotIndependentIdentity, true);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(rarePaidCredential), false);
  assert.equal(serialized.includes(rareRows[0].id), false);
  assert.equal(serialized.includes(rareRows[0].actor), false);
  assert.equal(serialized.includes(rareRows[0].paymentActor), false);
  assert.equal(snapshot.durableRareFunnel.coverage.retainedObservationStart, undefined);
  assert.equal(snapshot.durableRareFunnel.coverage.retainedObservationEnd, undefined);
  assert.equal(snapshot.durableRareFunnel.coverage.retainedDurationWholeDays, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("durable rare funnel deduplicates duplicate ids and retains parseable credential errors", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-dedup-"));
  const failingCredential = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "5000",
      asset: "0x5555555555555555555555555555555555555555",
      payTo: "0x6666666666666666666666666666666666666666",
    },
    payload: { authorization: { from: "0x7777777777777777777777777777777777777777" } },
  })).toString("base64");
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "rare-funnel-dedup-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  emitEvidenceTestResponse(telemetry, {
    originalUrl: "/extract?url=https%3A%2F%2Fexample.com",
    query: { url: "https://example.com" },
    headers: { "payment-signature": failingCredential },
    statusCode: 402,
    responseHeaders: { "x402-error": "authorization signature mismatch" },
    responseChunks: [Buffer.from("payment-failure-output")],
  });
  await telemetry.flush();
  const rows = await readRareFunnelRows(telemetry);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].paymentCredentialParsed, true);
  assert.equal(rows[0].result, "challenge");
  assert.equal(rows[0].paymentFailureCode, "payment_verification_failed");
  assert.equal(rows[0].paymentFailureEvidence, "generic_402");
  const ignoredHeaderJournal = await readFile(telemetry.paths.currentPath, "utf8");
  assert.equal(ignoredHeaderJournal.includes("authorization signature mismatch"), false);
  assert.equal(ignoredHeaderJournal.includes("generic_402"), true);
  await appendFile(telemetry.paths.rareFunnelPath, `${JSON.stringify(rows[0])}\n`);
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.durableRareFunnel.parseableCredentialAttemptEvents, 1);
  assert.equal(snapshot.durableRareFunnel.paymentErrorEvents, 1);
  assert.equal(snapshot.durableRareFunnel.paymentUnknownOrPartialEvents, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("durable rare funnel captures MCP typed paid outcomes separately from stream counters", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-mcp-typed-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "rare-funnel-mcp-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  const digest = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const decision = evaluateMcpTypedTelemetryOutcome({
    schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
    binding: {
      tool: "extract",
      productSku: "samedaydesk-extract",
      resource: "mcp://tool/extract",
      issuedOfferDigest: digest,
    },
    request: { jsonrpc: "2.0", hasId: true, id: 9, method: "tools/call" },
    response: { hasId: true, id: 9, kind: "tool_result" },
    credential: { state: "verified", offerDigest: digest },
    execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
    settlement: { state: "succeeded", offerDigest: digest },
  });
  telemetry.appendMcpTypedDecision(decision, null, "claude-code-marketplace-v1");
  await telemetry.flush();
  const rareRows = await readRareFunnelRows(telemetry);
  assert.equal(rareRows.length, 1);
  assert.equal(rareRows[0].captureProvenance, "mcp_typed_adapter");
  assert.equal(rareRows[0].route, "/mcp");
  assert.equal(rareRows[0].agentDiscoverySource, "claude-code-marketplace");
  assert.equal(rareRows[0].result, "paid_success");
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.durableRareFunnel.paidSuccessEvents, 1);
  assert.equal(snapshot.durableRareFunnel.byCaptureProvenance.mcp_typed_adapter, 1);
  assert.equal(snapshot.parseableCredentialAttemptEvents, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("durable rare funnel reloads after restart without claiming continuous history", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-restart-"));
  const options = {
    dataDir,
    secret: "rare-funnel-restart-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  };
  const writer = createCommerceTelemetry(options);
  emitEvidenceTestResponse(writer, {
    headers: { "payment-signature": "restart-unparseable-credential" },
    statusCode: 402,
  });
  await writer.flush();

  const restarted = createCommerceTelemetry(options);
  const snapshot = await restarted.snapshot({ days: 90 });
  assert.equal(snapshot.durableRareFunnel.paymentHeaderEvents, 1);
  assert.equal(snapshot.durableRareFunnel.coverage.requestedWindowComplete, false);
  assert.equal(snapshot.durableRareFunnel.coverage.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  await rm(dataDir, { recursive: true, force: true });
});

test("an old retained rare row is not proof of uninterrupted requested-window capture", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-coverage-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "rare-funnel-coverage-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": "coverage-unparseable-credential" },
    statusCode: 402,
  });
  await telemetry.flush();
  const [row] = await readRareFunnelRows(telemetry);
  row.ts = "2020-01-01T00:00:00.000Z";
  await writeFile(telemetry.paths.rareFunnelPath, `${JSON.stringify(row)}\n`);

  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.durableRareFunnel.coverage.retainedObservationStartsBeforeRequestedWindow, true);
  assert.equal(snapshot.durableRareFunnel.coverage.captureContinuityProven, false);
  assert.equal(snapshot.durableRareFunnel.coverage.requestedWindowComplete, false);
  assert.equal(snapshot.durableRareFunnel.boundaries.actorCountsAreNotOperatorCounts, true);
  assert.equal(snapshot.durableRareFunnel.independentOperatorCount, null);
  await rm(dataDir, { recursive: true, force: true });
});

test("single-writer concurrent rare appends stay parseable across bounded rotation", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-concurrent-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "rare-funnel-concurrent-secret",
    rareMaxBytes: 1,
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  for (let index = 0; index < 4; index += 1) {
    emitEvidenceTestResponse(telemetry, {
      headers: { "payment-signature": `concurrent-unparseable-${index}` },
      ip: `203.0.113.${120 + index}`,
      statusCode: 402,
    });
  }
  await telemetry.flush();
  const rows = await readRareFunnelRows(telemetry);
  assert.equal(rows.length, 2, "one current and one rotated bounded record remain");
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.durableRareFunnel.coverage.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.durableRareFunnel.coverage.requestedWindowComplete, false);
  assert.equal((await telemetry.storageStatus()).writerGate.crossProcessSafe, false);
  await rm(dataDir, { recursive: true, force: true });
});

test("durable rare funnel write failures remain visible to flush without leaking credentials", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rare-funnel-write-failure-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "rare-funnel-write-failure-secret" });
  await mkdir(telemetry.paths.rareFunnelPath, { recursive: true });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": "write-failure-rare-credential" },
    rawBody: Buffer.alloc(0),
    responseChunks: [Buffer.from("write-failure-rare-output")],
  });
  await assert.rejects(() => telemetry.flush());
  const traffic = await readFile(telemetry.paths.currentPath, "utf8");
  assert.match(traffic, /"result":"paid_success"/);
  assert.equal(traffic.includes("write-failure-rare-credential"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("malformed and hostile paid evidence inputs fail closed without escaping middleware", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-hostile-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-hostile-secret" });

  for (const req of [
    {
      path: "/extract", url: "/extract", originalUrl: "/extract", method: "GET",
      headers: { "payment-signature": "hostile-raw-body-credential" }, query: {}, ip: "203.0.113.210", socket: {},
      get rawBody() { throw new Error("hostile-raw-body-secret"); },
    },
    {
      path: "/extract", url: "/extract", originalUrl: "/extract", method: "GET",
      headers: { "payment-signature": "malformed-body-credential" }, query: {}, rawBody: "not-exact-bytes",
      ip: "203.0.113.211", socket: {},
    },
    {
      path: "/extract", url: "/extract", method: "GET",
      headers: { "payment-signature": "hostile-target-credential" }, query: {}, rawBody: Buffer.alloc(0),
      ip: "203.0.113.212", socket: {},
      get originalUrl() { throw new Error("hostile-target-secret"); },
    },
    {
      path: "/extract", url: "/extract", originalUrl: "/extract", method: "GET",
      headers: { "payment-signature": { toString() { throw new Error("hostile-credential-secret"); } } },
      query: {}, rawBody: Buffer.alloc(0), ip: "203.0.113.213", socket: {},
    },
  ]) {
    const res = evidenceTestResponse();
    assert.doesNotThrow(() => telemetry.middleware(req, res, () => {}));
    assert.doesNotThrow(() => res.end(Buffer.from("hostile-output-not-stored")));
    assert.doesNotThrow(() => res.finish());
  }
  await telemetry.flush();
  assert.deepEqual(await readPaidEvidenceRows(telemetry), []);
  const rawTraffic = await readFile(telemetry.paths.currentPath, "utf8");
  assert.equal(rawTraffic.includes("hostile-raw-body-secret"), false);
  assert.equal(rawTraffic.includes("hostile-target-secret"), false);
  assert.equal(rawTraffic.includes("hostile-credential-secret"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("paid evidence requires observing the response end before finish", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-no-end-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-no-end-secret" });
  const req = {
    path: "/extract",
    url: "/extract",
    originalUrl: "/extract",
    method: "GET",
    headers: { "payment-signature": "no-end-credential" },
    query: {},
    rawBody: Buffer.alloc(0),
    ip: "203.0.113.214",
    socket: {},
  };
  const res = evidenceTestResponse();
  delete res.end;
  telemetry.middleware(req, res, () => {});
  res.finish();
  await telemetry.flush();
  assert.deepEqual(await readPaidEvidenceRows(telemetry), []);
  await rm(dataDir, { recursive: true, force: true });
});

test("shutdown drain flushes the private paid evidence write", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-shutdown-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-shutdown-secret" });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": "shutdown-paid-credential" },
    responseChunks: [Buffer.from("shutdown-paid-output")],
  });
  await drainCommerceTelemetryForShutdown({ commerceTelemetry: telemetry });
  const rows = await readPaidEvidenceRows(telemetry);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].paymentProtocol, "x402");
  await rm(dataDir, { recursive: true, force: true });
});

test("private paid evidence append failures remain visible to flush and shutdown", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-paid-evidence-write-failure-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "paid-evidence-write-failure-secret" });
  await mkdir(telemetry.paths.paidEvidencePath, { recursive: true });
  emitEvidenceTestResponse(telemetry, {
    headers: { "payment-signature": "write-failure-credential" },
    rawBody: Buffer.alloc(0),
    responseChunks: [Buffer.from("write-failure-output")],
  });

  await assert.rejects(() => telemetry.flush());
  await assert.rejects(() => drainCommerceTelemetryForShutdown({ commerceTelemetry: telemetry }));
  const traffic = await readFile(telemetry.paths.currentPath, "utf8");
  assert.match(traffic, /"result":"paid_success"/);
  await rm(dataDir, { recursive: true, force: true });
});

test("unpaid paid-POST requests do not persist application telemetry", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-unpaid-post-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "test-secret" });
  for (const statusCode of [400, 402]) {
    const listeners = new Map();
    telemetry.middleware({
      path: "/commerce/payment-offer-preflight",
      url: "/commerce/payment-offer-preflight",
      method: "POST",
      headers: {},
      query: {},
      ip: "203.0.113.91",
      socket: {},
    }, {
      statusCode,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    }, () => {});
    listeners.get("finish")?.();
  }
  await telemetry.flush();
  const contents = await readFile(telemetry.paths.currentPath, "utf8").catch((error) => (
    error?.code === "ENOENT" ? "" : Promise.reject(error)
  ));
  assert.equal(contents, "");
  await rm(dataDir, { recursive: true, force: true });
});

test("unpaid POST /extract/batch still persists challenge and invalid-body rows", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-unpaid-extract-batch-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });
  const secretUrl = "https://private.example/do-not-retain";
  function run({ statusCode, body, headers = {} }) {
    const listeners = new Map();
    telemetry.middleware({
      path: "/extract/batch",
      url: "/extract/batch",
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      query: {},
      body,
      ip: "203.0.113.94",
      socket: {},
    }, {
      statusCode,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    }, () => {});
    listeners.get("finish")?.();
  }
  run({
    statusCode: 402,
    body: { urls: [secretUrl, "https://beta.example/"] },
    headers: { "x-samedaydesk-agent-source": "agent-skills-v1" },
  });
  run({ statusCode: 400, body: { urls: "not-an-array" } });
  run({ statusCode: 400, body: {} });
  await telemetry.flush();
  const rows = (await readFile(telemetry.paths.currentPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 3);
  assert.equal(rows.every((row) => row.route === "/extract/batch"), true);
  assert.equal(rows.every((row) => row.kind === "paid"), true);
  assert.equal(rows.every((row) => row.matched === true), true);
  assert.equal(rows.every((row) => row.method === "POST"), true);
  assert.equal(rows[0].status, 402);
  assert.equal(rows[0].result, "challenge");
  assert.equal(rows[0].requestConstruction, "constructed");
  assert.equal(rows[0].requestConstructionRequiredKeyCount, 1);
  assert.equal(rows[0].declaredAgentDiscoverySource, "agent-skills");
  assert.equal(rows[0].paymentPresent, false);
  assert.equal(rows[1].status, 400);
  assert.equal(rows[1].result, "validation_failure");
  assert.equal(rows[1].requestConstruction, "missing_required_input");
  assert.equal(rows[2].requestConstruction, "missing_required_input");
  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  assert.equal(raw.includes("private.example"), false);
  assert.equal(raw.includes(secretUrl), false);
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.constructedRequestEvents, 1);
  assert.deepEqual({ ...snapshot.constructedRequestByRoute }, { "/extract/batch": 1 });
  assert.equal(snapshot.agentSourceFunnel["agent-skills"].challengeActors, 1);
  assert.equal(JSON.stringify(snapshot).includes("declaredAgentDiscoverySource"), false);
  assert.equal(JSON.stringify(snapshot).includes("private.example"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("historical unmatched /extract/* rows stay unmatched and are not backfilled as batch", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-extract-star-legacy-"));
  const start = new Date(Date.now() - 60_000).toISOString();
  const legacy = privacySafeEvent({
    ts: start,
    actor: "bbbbbbbbbbbbbbbbbbbbbbbb",
    originClass: "external",
    agentDiscoverySource: null,
    method: "POST",
    route: "/extract/*",
    kind: "unmatched",
    matched: false,
    queryKeys: [],
    requestConstruction: "not_measured",
    status: 402,
    result: "unmatched",
  });
  await seedEventFiles(dataDir, { current: [legacy] });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.unmatchedRequests["/extract/*"], 1);
  assert.equal(snapshot.byRoute["/extract/*"], 1);
  assert.equal(snapshot.byRoute["/extract/batch"], undefined);
  assert.equal(snapshot.constructedRequestEvents, 0);
  assert.equal(snapshot.constructedRequestByRoute["/extract/batch"], undefined);
  const stored = JSON.parse(await readFile(path.join(dataDir, "commerce-events.ndjson"), "utf8"));
  assert.equal(stored.route, "/extract/*");
  assert.equal(stored.kind, "unmatched");
  assert.equal(stored.matched, false);
  await rm(dataDir, { recursive: true, force: true });
});

test("extract-batch body construction inspects urls bounds without retaining values", () => {
  for (const body of [
    { urls: [42] }, { urls: [true] }, { urls: ["not-a-url"] },
    { urls: ["http://example.com"] }, { urls: ["https://127.0.0.1"] },
    { urls: ["https://u:p@example.com"] },
    { urls: ["https://example.com"], fields: ["nonexistent"] },
    { urls: ["https://example.com"], fields: [] },
    { urls: ["https://example.com"], fields: ["title", "title"] },
    { urls: ["https://example.com"], extra: true },
    { urls: ["https://example.com/" + "x".repeat(3000)] },
  ]) {
    assert.deepEqual(classifyExtractBatchRequestConstruction(body), {
      status: "missing_required_input", requiredKeyCount: 1,
    }, JSON.stringify(body));
  }
  assert.deepEqual(classifyExtractBatchRequestConstruction({
    urls: ["https://alpha.example/", "https://beta.example/"],
  }), { status: "constructed", requiredKeyCount: 1 });
  assert.deepEqual(classifyExtractBatchRequestConstruction({ urls: ["https://one.example/"] }), {
    status: "constructed",
    requiredKeyCount: 1,
  });
  assert.deepEqual(classifyExtractBatchRequestConstruction({
    urls: ["https://a.example/", "https://b.example/", "https://c.example/", "https://d.example/", "https://e.example/"],
  }), { status: "constructed", requiredKeyCount: 1 });
  assert.deepEqual(classifyExtractBatchRequestConstruction({ urls: [] }), {
    status: "missing_required_input",
    requiredKeyCount: 1,
  });
  assert.deepEqual(classifyExtractBatchRequestConstruction({ urls: ["https://too-many.example/"].concat(Array.from({ length: 5 }, () => "https://x.example/")) }), {
    status: "missing_required_input",
    requiredKeyCount: 1,
  });
  assert.deepEqual(classifyExtractBatchRequestConstruction({ urls: ["  "] }), {
    status: "missing_required_input",
    requiredKeyCount: 1,
  });
  assert.deepEqual(classifyExtractBatchRequestConstruction({ urls: "https://example.com" }), {
    status: "missing_required_input",
    requiredKeyCount: 1,
  });
  assert.deepEqual(classifyExtractBatchRequestConstruction(null), {
    status: "missing_required_input",
    requiredKeyCount: 1,
  });
  assert.deepEqual(classifyExtractBatchRequestConstruction(["https://example.com"]), {
    status: "missing_required_input",
    requiredKeyCount: 1,
  });
});

test("semantic unmatched classification is high precision and excludes technical misses", () => {
  assert.equal(isSemanticUnmatched({ route: "/morpho-risk/*", kind: "unmatched", matched: false, status: 404 }), true);
  assert.equal(isSemanticUnmatched({ route: "/repository-audit/*", kind: "unmatched", matched: false, status: 404 }), true);
  assert.equal(isSemanticUnmatched({ route: "/assets/*", kind: "unmatched", matched: false, status: 404 }), false);
  assert.equal(isSemanticUnmatched({ route: "/:opaque/*", kind: "unmatched", matched: false, status: 404 }), false);
  assert.equal(isSemanticUnmatched({ route: "/mcp/sse", kind: "unmatched", matched: false, status: 404 }), true);
  assert.equal(isSemanticUnmatched({ route: "/mcp/*", kind: "unmatched", matched: false, status: 404 }), false);
  assert.equal(isSemanticUnmatched({ route: "/schemas/*", kind: "unmatched", matched: false, status: 404 }), false);
  assert.equal(isSemanticUnmatched({ route: "/defi/morpho-position", kind: "paid", matched: true, status: 402 }), false);
});

test("aggregate snapshot excludes internal and crawler events and exposes no actor IDs", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-events-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    internalToken: "owner-canary",
    settlementEvidenceSince: "2020-01-01T00:00:00.000Z",
    mcpTransportProbeSince: "2020-01-01T00:00:00.000Z",
    payerClasses: [{ address: "0x1111111111111111111111111111111111111111", class: "validation" }],
    maxBytes: 1024 * 1024,
  });

  function run({ path: requestPath, status = 200, headers = {}, responseHeaders = {}, query = {}, ip = "203.0.113.10" }) {
    const listeners = new Map();
    const req = {
      path: requestPath,
      url: requestPath,
      method: "GET",
      headers,
      query,
      ip,
      socket: {},
    };
    const res = {
      statusCode: status,
      once(name, listener) {
        listeners.set(name, listener);
      },
      getHeader(name) {
        return responseHeaders[String(name).toLowerCase()];
      },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  run({ path: "/.well-known/x402", status: 200 });
  run({
    path: "/defi/morpho-position",
    status: 402,
    query: { address: "secret-value" },
    responseHeaders: {
      "payment-required": "opaque-x402-challenge",
      "www-authenticate": "Payment id=opaque",
    },
  });
  const paymentSignature = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:8453", amount: "20000", asset: "0x2222222222222222222222222222222222222222", payTo: "0x3333333333333333333333333333333333333333" },
    payload: { authorization: { from: "0x1111111111111111111111111111111111111111" } },
    extensions: { "payment-identifier": { info: { id: "order_1234567890abcdef" } } },
  })).toString("base64");
  const settlementReference = `0x${"3".repeat(64)}`;
  const paymentResponse = Buffer.from(JSON.stringify({
    success: true,
    transaction: settlementReference,
    amount: "20000",
    network: "eip155:8453",
  })).toString("base64");
  run({ path: "/defi/morpho-position", status: 200, headers: { "payment-signature": paymentSignature }, responseHeaders: { "payment-response": paymentResponse } });
  run({ path: "/defi/morpho-position", status: 200, headers: { "payment-signature": paymentSignature }, responseHeaders: { "payment-response": paymentResponse, "x-payment-replay": "hit" } });
  run({ path: "/mcp", status: 200 });
  run({ path: "/owner", status: 404, headers: { "x-samedaydesk-internal": "owner-canary" } });
  run({ path: "/crawler", status: 404, headers: { "user-agent": "ExampleBot/1.0" } });
  run({ path: "/mcp", status: 200, headers: { "user-agent": "SentinelOracle/0.1 liveness-only" } });
  run({ path: "/extract", status: 402, headers: { "user-agent": "AgentReeve/5.1" } });
  run({ path: "/openapi.json", status: 200, headers: { "user-agent": "Agent402/1.0" } });
  run({ path: "/defi/morpho-position", status: 402, headers: { "user-agent": "entropy-daemon-trust-oracle/2.0" } });
  run({ path: "/.env.production", status: 404, headers: { "user-agent": "Mozilla/5.0" } });
  run({ path: "/.git/HEAD", status: 404, headers: { "user-agent": "Mozilla/5.0" } });
  run({ path: "/wp-json/", status: 404, headers: { "user-agent": "Mozilla/5.0" } });
  run({ path: "/api/config", status: 404, headers: { "user-agent": "Mozilla/5.0" } });
  run({ path: "/js/env.js", status: 404, headers: { "user-agent": "Mozilla/5.0" } });
  run({ path: "/deep-audit", status: 402, headers: { "user-agent": "litebeam-probe/1.0" } });
  run({ path: "/openapi.json", status: 200, headers: { "user-agent": "SameDayDesk-Agent402-Integrity/0.1" } });
  run({ path: "/morpho-risk/quote", status: 404 });
  run({ path: "/mcp/sse", status: 404 });
  run({ path: "/assets/logo.svg", status: 404 });
  run({ path: "/someone@example.com/private", status: 404 });
  run({ path: "/schemas/wallet-policy-conformance-v1.json", status: 200 });
  run({ path: "/security/wallet-policy-conformance", status: 402 });

  await telemetry.flush();
  const storage = await telemetry.storageStatus();
  assert.equal(storage.ready, true);
  assert.ok(storage.currentBytes > 0);
  assert.equal(storage.boundedBytes, COMMERCE_PROSPECTIVE_SEGMENT_COUNT * 1024 * 1024);
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.externalEvents, 11);
  assert.equal(snapshot.externalActors, 1);
  assert.equal(snapshot.repeatExternalActors, 1);
  assert.equal(snapshot.byResult.discovery, 2);
  assert.equal(snapshot.byResult.challenge, 2);
  assert.equal(snapshot.byResult.paid_success, 1);
  assert.equal(snapshot.byResult.replay_success, 1);
  assert.equal(snapshot.replaySuccessEvents, 1);
  assert.equal(snapshot.paidSuccessActors, 1);
  assert.equal(snapshot.repeatPaidSuccessActors, 0);
  assert.equal(snapshot.independentPaidSuccessActors, 0);
  assert.equal(snapshot.repeatIndependentPaidSuccessActors, 0);
  assert.equal(snapshot.agentDiscoveryObservations, 5);
  assert.equal(snapshot.agentDiscoveryActors, 5);
  assert.equal(snapshot.repeatAgentDiscoveryActors, 0);
  assert.equal(snapshot.agentDiscoveryBySource.agent402, 1);
  assert.equal(snapshot.agentDiscoveryBySource["generic-agent-indexer"], 4);
  assert.equal(snapshot.agentDiscoveryByRoute["/openapi.json"], 1);
  assert.equal(snapshot.agentDiscoveryBySourceRoute.agent402["/openapi.json"], 1);
  assert.equal(snapshot.agentPaidRouteObservations, 4);
  assert.equal(snapshot.agentChallengeObservations, 3);
  assert.equal(snapshot.agentChallengeActors, 3);
  assert.equal(snapshot.repeatAgentChallengeActors, 0);
  assert.equal(snapshot.agentChallengeRate, 0.75);
  assert.equal(snapshot.agentChallengeBySource["generic-agent-indexer"], 3);
  assert.equal(snapshot.agentChallengeByRoute["/extract"], 1);
  assert.equal(snapshot.agentChallengeByRoute["/defi/morpho-position"], 1);
  assert.equal(snapshot.agentChallengeByRoute["/deep-audit"], 1);
  assert.equal(snapshot.agentChallengeBySourceRoute["generic-agent-indexer"]["/extract"], 1);
  assert.equal(snapshot.agentChallengeConvertedPaidSuccesses, 0);
  assert.equal(snapshot.agentChallengeConvertedActors, 0);
  assert.equal(snapshot.independentAgentChallengeConvertedActors, 0);
  assert.equal(snapshot.agentChallengeActorConversionRate, 0);
  assert.equal(snapshot.paymentHeaderEvents, 2);
  assert.equal(snapshot.parseableCredentialAttemptEvents, 2);
  assert.equal(snapshot.unparseablePaymentHeaderEvents, 0);
  assert.equal(snapshot.parseableCredentialAttemptActors, 1);
  assert.equal(snapshot.repeatParseableCredentialAttemptActors, 1);
  assert.equal(snapshot.credentialAttemptByProtocol.x402, 2);
  assert.equal(snapshot.credentialAttemptByResult.paid_success, 1);
  assert.equal(snapshot.credentialAttemptByResult.replay_success, 1);
  assert.equal(snapshot.credentialAttemptByClass.validation, 2);
  assert.equal(snapshot.paidSuccessByClass.validation, 1);
  assert.equal(snapshot.paidSuccessByClassRoute.validation["/defi/morpho-position"], 1);
  assert.equal(snapshot.settlementReferenceEligiblePaidSuccesses, 1);
  assert.equal(snapshot.settlementReferencePaidSuccesses, 1);
  assert.equal(snapshot.missingSettlementReferencePaidSuccesses, 0);
  assert.equal(snapshot.distinctSettlementReferences, 1);
  assert.equal(snapshot.settlementReferenceCoverage, 1);
  assert.deepEqual({ ...snapshot.settlementEvidenceByClass.validation }, {
    paidSuccesses: 1,
    withReference: 1,
    missingReference: 0,
  });
  assert.equal(snapshot.paidSuccessByRoute["/defi/morpho-position"], 1);
  assert.equal(snapshot.paidSuccessByProtocol.x402, 1);
  assert.equal(snapshot.byProtocolResult.mpp_challenge, 1);
  assert.equal(snapshot.byProtocolResult.x402_challenge, 1);
  assert.equal(snapshot.byProtocolResult.x402_paid_success, 1);
  assert.equal(snapshot.paymentIdentifierEvents, 2);
  assert.equal(snapshot.byResult.protocol_discovery, 1);
  assert.equal(snapshot.byResult.unmatched, 4);
  assert.equal(snapshot.unmatchedRequests["/morpho-risk/*"], 1);
  assert.equal(snapshot.unmatchedRequests["/mcp/sse"], 1);
  assert.equal(snapshot.unmatchedRequests["/assets/*"], 1);
  assert.equal(snapshot.unmatchedRequests["/:opaque/*"], 1);
  assert.equal(snapshot.mcpTransportProbeEvents, 1);
  assert.equal(snapshot.mcpTransportProbeActors, 1);
  assert.equal(snapshot.repeatMcpTransportProbeActors, 0);
  assert.deepEqual({ ...snapshot.mcpTransportProbeByRoute }, { "/mcp/sse": 1 });
  assert.equal(snapshot.semanticUnmatchedEvents, 2);
  assert.equal(snapshot.semanticUnmatchedActors, 1);
  assert.equal(snapshot.repeatSemanticUnmatchedActors, 1);
  assert.deepEqual({ ...snapshot.semanticUnmatched }, { "/morpho-risk/*": 1, "/mcp/sse": 1 });
  assert.deepEqual(snapshot.policyContractFunnel.exactAction, {
    contractRoute: "/schemas/wallet-policy-conformance-v1.json",
    paidRoute: "/security/wallet-policy-conformance",
    contractReads: 1,
    contractActors: 1,
    challengeContinuationActors: 1,
    credentialContinuationActors: 0,
    paidDeliveryContinuationActors: 0,
  });
  assert.equal(snapshot.policyContractFunnel.stateful.contractReads, 0);
  assert.match(snapshot.policyContractFunnelPolicy, /Historical \/schemas\/\*/);
  assert.equal(JSON.stringify(snapshot).includes("secret-value"), false);
  assert.equal(JSON.stringify(snapshot).includes("0x1111111111111111111111111111111111111111"), false);
  assert.equal(JSON.stringify(snapshot).includes(settlementReference), false);
  assert.equal(JSON.stringify(snapshot).includes("order_1234567890abcdef"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, "actors"), false);
  assert.equal(JSON.stringify(snapshot).includes("0x1111111111111111111111111111111111111111"), false);

  await rm(dataDir, { recursive: true, force: true });
});

test("only explicitly classified independent payers enter independent demand", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-independent-"));
  const payer = "0x2222222222222222222222222222222222222222";
  const signature = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:8453", amount: "50000", asset: "0x4444444444444444444444444444444444444444", payTo: "0x5555555555555555555555555555555555555555" },
    payload: { authorization: { from: payer } },
  })).toString("base64");
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    settlementEvidenceSince: "2020-01-01T00:00:00.000Z",
    payerClasses: [{ address: payer, class: "independent" }],
  });

  function paidSuccess() {
    const listeners = new Map();
    const req = {
      path: "/extract", url: "/extract", method: "GET",
      headers: { "payment-signature": signature, "user-agent": "Agent402/1.0" }, query: {}, ip: "203.0.113.30", socket: {},
    };
    const res = {
      statusCode: 200,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  paidSuccess();
  paidSuccess();
  await telemetry.flush();
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.paidSuccessByClass.independent, 2);
  assert.equal(snapshot.paidSuccessByClassRoute.independent["/extract"], 2);
  assert.equal(snapshot.paidSuccessByDiscoverySource.agent402, 2);
  assert.equal(snapshot.paidSuccessByDiscoverySourceRoute.agent402["/extract"], 2);
  assert.equal(snapshot.independentPaidSuccessByDiscoverySource.agent402, 2);
  assert.equal(snapshot.agentDiscoveryObservations, 0);
  assert.equal(snapshot.agentPaidRouteObservations, 0);
  assert.equal(snapshot.agentChallengeObservations, 0);
  assert.equal(snapshot.agentChallengeRate, null);
  assert.equal(snapshot.agentChallengeConvertedPaidSuccesses, 0);
  assert.equal(snapshot.agentChallengeConvertedActors, 0);
  assert.equal(snapshot.agentChallengeActorConversionRate, null);
  assert.equal(snapshot.parseableCredentialAttemptEvents, 2);
  assert.equal(snapshot.credentialAttemptByClass.independent, 2);
  assert.equal(snapshot.independentPaidSuccessActors, 1);
  assert.equal(snapshot.repeatIndependentPaidSuccessActors, 1);
  assert.equal(snapshot.settlementReferenceEligiblePaidSuccesses, 2);
  assert.equal(snapshot.missingSettlementReferencePaidSuccesses, 2);
  assert.equal(snapshot.settlementReferenceCoverage, 0);
  assert.equal(snapshot.settlementEvidenceByClass.independent.missingReference, 2);
  assert.equal(JSON.stringify(snapshot).includes(payer), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("challenge conversion requires conservative same-actor continuity", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-challenge-conversion-"));
  const payer = "0x3333333333333333333333333333333333333333";
  const signature = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:8453", amount: "50000", asset: "0x6666666666666666666666666666666666666666", payTo: "0x7777777777777777777777777777777777777777" },
    payload: { authorization: { from: payer } },
  })).toString("base64");
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    payerClasses: [{ address: payer, class: "independent" }],
  });

  function run({ headers, ip, status }) {
    const listeners = new Map();
    const req = {
      path: "/extract", url: "/extract", method: "GET",
      headers, query: { url: "not-stored" }, ip, socket: {},
    };
    const res = {
      statusCode: status,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  const userAgent = "Agent402/2.0";
  run({ headers: { "user-agent": userAgent }, ip: "203.0.113.60", status: 402 });
  run({ headers: { "user-agent": userAgent, "payment-signature": signature }, ip: "203.0.113.60", status: 200 });
  run({ headers: { "user-agent": "DifferentBuyer/1.0", "payment-signature": signature }, ip: "203.0.113.61", status: 200 });

  await telemetry.flush();
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentChallengeObservations, 1);
  assert.equal(snapshot.agentChallengeActors, 1);
  assert.equal(snapshot.agentChallengeConvertedPaidSuccesses, 1);
  assert.equal(snapshot.agentChallengeConvertedActors, 1);
  assert.equal(snapshot.independentAgentChallengeConvertedActors, 1);
  assert.equal(snapshot.agentChallengeActorConversionRate, 1);
  assert.equal(snapshot.agentChallengeConvertedBySource.agent402, 1);
  assert.equal(snapshot.agentChallengeConvertedByClass.independent, 1);
  assert.deepEqual(snapshot.agentSourceFunnel.agent402, {
    discoveryObservations: 1,
    discoveryActors: 1,
    repeatDiscoveryActors: 0,
    paidRouteObservations: 1,
    paidRouteActors: 1,
    repeatPaidRouteActors: 0,
    challengeObservations: 1,
    challengeActors: 1,
    repeatChallengeActors: 0,
    challengeObservationRate: 1,
    challengeActorRate: 1,
    credentialAttemptEvents: 1,
    credentialAttemptActors: 1,
    repeatCredentialAttemptActors: 0,
    challengeConvertedPaidSuccesses: 1,
    challengeConvertedActors: 1,
    challengeActorConversionRate: 1,
    paidSuccesses: 1,
    paidSuccessActors: 1,
    repeatPaidSuccessActors: 0,
    independentPaidSuccesses: 1,
    independentPaidSuccessActors: 1,
  });
  assert.equal(snapshot.agentSourceFunnel["direct-or-unattributed"].credentialAttemptActors, 1);
  assert.equal(snapshot.agentSourceFunnel["direct-or-unattributed"].paidSuccessActors, 1);
  assert.equal(snapshot.agentSourceFunnel["direct-or-unattributed"].challengeActors, 0);
  assert.equal(snapshot.paidSuccessByClass.independent, 2);
  assert.equal(snapshot.paymentHeaderEvents, 2);
  assert.equal(snapshot.parseableCredentialAttemptEvents, 2);
  assert.equal(snapshot.unparseablePaymentHeaderEvents, 0);
  assert.equal(snapshot.parseableCredentialAttemptActors, 1);
  assert.equal(snapshot.repeatParseableCredentialAttemptActors, 1);
  assert.equal(snapshot.credentialAttemptByProtocol.x402, 2);
  assert.equal(snapshot.credentialAttemptByResult.paid_success, 2);
  assert.equal(snapshot.credentialAttemptByClass.independent, 2);
  assert.equal(JSON.stringify(snapshot).includes(payer), false);
  assert.equal(JSON.stringify(snapshot).includes("not-stored"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("aggregate snapshot honors a declared external experiment baseline", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-baseline-"));
  const externalSince = new Date(Date.now() + 60_000).toISOString();
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    externalSince,
  });
  const listeners = new Map();
  const req = {
    path: "/extract",
    url: "/extract",
    method: "GET",
    headers: {},
    query: { url: "not-stored" },
    ip: "203.0.113.20",
    socket: {},
  };
  const res = {
    statusCode: 402,
    once(name, listener) {
      listeners.set(name, listener);
    },
  };
  telemetry.middleware(req, res, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.externalSince, externalSince);
  assert.equal(snapshot.externalEvents, 0);
  assert.equal(JSON.stringify(snapshot).includes("not-stored"), false);

  await rm(dataDir, { recursive: true, force: true });
});

test("machine discovery uses an independent baseline and excludes owned monitors", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-discovery-baseline-"));
  const baseline = new Date(Date.now() + 60_000).toISOString();
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: baseline,
  });

  function run(userAgent) {
    const listeners = new Map();
    const req = {
      path: "/openapi.json", url: "/openapi.json", method: "GET",
      headers: { "user-agent": userAgent }, query: {}, ip: "203.0.113.40", socket: {},
    };
    const res = {
      statusCode: 200,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    };
    telemetry.middleware(req, res, () => {});
    listeners.get("finish")?.();
  }

  run("Agent402/1.0");
  run("SameDayDesk-Agent402-Integrity/0.1");
  await telemetry.flush();
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoverySince, baseline);
  assert.equal(snapshot.agentDiscoveryObservations, 0);
  assert.equal(snapshot.agentPaidRouteObservations, 0);
  assert.equal(snapshot.agentChallengeObservations, 0);
  assert.equal(snapshot.agentChallengeRate, null);
  assert.equal(snapshot.agentChallengeConvertedPaidSuccesses, 0);
  assert.equal(snapshot.agentChallengeConvertedActors, 0);
  assert.equal(snapshot.agentChallengeActorConversionRate, null);
  assert.equal(snapshot.parseableCredentialAttemptEvents, 0);
  assert.equal(snapshot.unparseablePaymentHeaderEvents, 0);
  assert.equal(snapshot.externalEvents, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("provider source detail starts prospectively without reclassifying earlier events", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-source-detail-baseline-"));
  const detailBaseline = new Date(Date.now() + 60_000).toISOString();
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
    agentSourceDetailSince: detailBaseline,
  });
  const listeners = new Map();
  const req = {
    path: "/openapi.json",
    url: "/openapi.json",
    method: "GET",
    headers: { "user-agent": "OAI-SearchBot/1.4" },
    query: {},
    ip: "203.0.113.90",
    socket: {},
  };
  const res = {
    statusCode: 200,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  };
  telemetry.middleware(req, res, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.agentDiscoveryBySource["openai-search"], 1);
  assert.equal(snapshot.agentSourceDetailSince, detailBaseline);
  assert.equal(snapshot.agentSourceDetailObservations, 0);
  assert.equal(snapshot.agentSourceDetailActors, 0);
  assert.equal(Object.keys(snapshot.agentSourceDetailFunnel).length, 0);

  await rm(dataDir, { recursive: true, force: true });
});

function privacySafeEvent({
  ts,
  actor = "aaaaaaaaaaaaaaaaaaaaaaaa",
  originClass = "crawler",
  agentDiscoverySource = "agent402",
  method = "GET",
  route = "/extract",
  kind = "paid",
  matched = true,
  queryKeys = ["url"],
  requestConstruction = "constructed",
  status = 402,
  result = "challenge",
  ...rest
} = {}) {
  return {
    v: 3,
    id: "00000000-0000-4000-8000-000000000001",
    ts,
    actor,
    originClass,
    agentDiscoverySource,
    method,
    route,
    matched,
    kind,
    queryKeys,
    requestConstruction,
    requestConstructionRequiredKeyCount:
      requestConstruction === "constructed" || requestConstruction === "missing_required_input" ? 1 : 0,
    paymentPresent: false,
    paymentCredentialParsed: false,
    paymentProtocol: null,
    paymentFailureCode: null,
    protocolsOffered: ["x402"],
    replayed: false,
    paymentActor: null,
    paymentIdentifier: null,
    settlementReference: null,
    settlementAmountAtomic: null,
    settlementNetwork: null,
    settlementCurrency: null,
    status,
    result,
    durationMs: 1,
    ...rest,
  };
}

function discoveryEvent(ts, actor = "aaaaaaaaaaaaaaaaaaaaaaaa") {
  return privacySafeEvent({
    ts,
    actor,
    requestConstruction: "not_measured",
    route: "/openapi.json",
    kind: "discovery",
    matched: true,
    queryKeys: [],
    status: 200,
    result: "discovery",
  });
}

function constructedCrawlerEvent(ts, actor = "cccccccccccccccccccccccc") {
  return privacySafeEvent({
    ts,
    actor,
    originClass: "crawler",
    agentDiscoverySource: "agent402",
    route: "/extract",
    kind: "paid",
    matched: true,
    queryKeys: ["url"],
    requestConstruction: "constructed",
    status: 402,
    result: "challenge",
  });
}

function omitField(event, key) {
  const next = { ...event };
  delete next[key];
  return next;
}

function settledPaidSuccessEvent(ts, actor = "fedcbafedcbafedcbafedcba") {
  return {
    ...paidSuccessEvent(ts, actor),
    settlementReference: `0x${"ab".repeat(32)}`,
    settlementAmountAtomic: "10000",
    settlementNetwork: "eip155:8453",
    settlementCurrency: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  };
}

function sourcedPaidSuccessEvent(ts, actor = "aaaaaaaaaaaaaaaaaaaaaaaa") {
  return {
    ...settledPaidSuccessEvent(ts, actor),
    paymentActor: "abababababababababababab",
    paymentIdentifier: "cdcdcdcdcdcdcdcdcdcdcdcd",
  };
}

function mcpProbeEvent(ts, actor = "eeeeeeeeeeeeeeeeeeeeeeee") {
  return privacySafeEvent({
    ts,
    actor,
    originClass: "external",
    agentDiscoverySource: null,
    route: "/mcp/sse",
    kind: "unmatched",
    matched: false,
    queryKeys: [],
    requestConstruction: "not_measured",
    status: 404,
    result: "unmatched",
  });
}

function paidSuccessEvent(ts, actor = "abcdefabcdefabcdefabcdef") {
  return privacySafeEvent({
    ts,
    actor,
    originClass: "external",
    agentDiscoverySource: "openai-user",
    route: "/extract",
    kind: "paid",
    matched: true,
    queryKeys: ["url"],
    requestConstruction: "not_measured",
    paymentPresent: true,
    paymentCredentialParsed: true,
    paymentProtocol: "x402",
    paymentActor: "abababababababababababab",
    status: 200,
    result: "paid_success",
  });
}

function sourceDetailDiscoveryEvent(ts, actor = "bbbbbbbbbbbbbbbbbbbbbbbb") {
  return privacySafeEvent({
    ts,
    actor,
    originClass: "crawler",
    agentDiscoverySource: "openai-user",
    requestConstruction: "not_measured",
    route: "/openapi.json",
    kind: "discovery",
    matched: true,
    queryKeys: [],
    status: 200,
    result: "discovery",
  });
}

function assertCompleteIntervalIncludesCounted(label, coverage, observationStart, countedTimestamps, candidateTimestamps) {
  if (coverage !== COMMERCE_COVERAGE_COMPLETE) return;
  const startMs = Date.parse(observationStart);
  assert.equal(Number.isFinite(startMs), true, `${label} complete observationStart must be finite`);
  for (const ts of countedTimestamps) {
    assert.ok(
      Date.parse(ts) >= startMs,
      `${label} complete interval starts at ${observationStart} but counted ${ts}`,
    );
  }
  for (const ts of candidateTimestamps) {
    if (Date.parse(ts) >= startMs) {
      assert.ok(
        countedTimestamps.includes(ts),
        `${label} complete interval omitted counted component ${ts}`,
      );
    }
  }
}

function assertPublicOutputHidesExactTiming(snapshot, exactValues) {
  const serialized = JSON.stringify(snapshot);
  assert.equal(Object.hasOwn(snapshot, "retainedObservationStart"), false);
  assert.equal(Object.hasOwn(snapshot, "retainedObservationEnd"), false);
  assert.equal(Object.hasOwn(snapshot, "retainedDurationMs"), false);
  assert.equal(Object.hasOwn(snapshot, "retainedDurationDays"), false);
  assert.equal(snapshot.coverage.retainedObservationStart, undefined);
  assert.equal(snapshot.coverage.retainedObservationEnd, undefined);
  assert.equal(snapshot.coverage.retainedDurationMs, undefined);
  assert.equal(snapshot.coverage.retainedDurationDays, undefined);
  for (const value of exactValues) {
    if (value === null || value === undefined || value === "") continue;
    assert.equal(
      serialized.includes(String(value)),
      false,
      `public output leaked ${String(value)}`,
    );
  }
}

function assertIntegrityUnknown(snapshot) {
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  assert.equal(snapshot.coverage.integrity.status, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.requestedWindowComplete, false);
  for (const metric of Object.values(snapshot.coverage.metrics)) {
    assert.equal(metric.coverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
    assert.equal(metric.complete, false);
    if (!metric.components) continue;
    for (const component of Object.values(metric.components)) {
      assert.equal(component.coverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
      assert.equal(component.complete, false);
    }
  }
}

function assertCannotUndercountWhileClaimingComplete(snapshot, label) {
  assertIntegrityUnknown(snapshot);
  assert.ok(snapshot.coverage.integrity.currentFile.unusableRecordCount >= 1, `${label} must be unusable`);
  const claimedCompleteZero = snapshot.requestedWindowCoverage === COMMERCE_COVERAGE_COMPLETE
    && (snapshot.byResult?.paid_success || 0) === 0
    && (snapshot.constructedRequestEvents || 0) === 0;
  assert.equal(claimedCompleteZero, false, `${label} claimed complete while undercounting`);
}

async function snapshotCompleteWindowWith(event, extraOptions = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-v3-shape-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const end = new Date(now - 1000).toISOString();
  await seedEventFiles(dataDir, {
    current: [discoveryEvent(start), typeof event === "function" ? event(end) : event],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
    credentialAttemptSince: start,
    settlementEvidenceSince: start,
    ...extraOptions,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  return { snapshot, dataDir, start, end };
}

async function seedEventFiles(dataDir, { rotated = [], current = [] } = {}) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (rotated.length) {
    await writeFile(
      path.join(dataDir, "commerce-events.1.ndjson"),
      `${rotated.map((event) => JSON.stringify(event)).join("\n")}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }
  if (current.length) {
    await writeFile(
      path.join(dataDir, "commerce-events.ndjson"),
      `${current.map((event) => JSON.stringify(event)).join("\n")}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  }
}

test("coverage helper classifies incomplete windows as unknown_for_full_window", () => {
  const generatedAtMs = Date.parse("2026-08-21T00:21:21.579Z");
  const retainedStart = Date.parse("2026-08-20T21:53:22.761Z");
  const retainedEnd = generatedAtMs;
  const coverage = describeRetentionCoverage({
    generatedAtMs,
    requestedWindowDays: 90,
    retainedObservationStartMs: retainedStart,
    retainedObservationEndMs: retainedEnd,
    retainedParseableEventCount: 15181,
    baselines: {
      requestConstruction: Date.parse("2026-08-13T16:25:03.766Z"),
      external: Date.parse("2026-08-09T00:46:22.000Z"),
    },
  });
  assert.equal(coverage.requestedWindowDays, 90);
  assert.equal(coverage.requestedWindowComplete, false);
  assert.equal(coverage.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(coverage.metrics.requestConstruction.complete, false);
  assert.equal(coverage.metrics.requestConstruction.coverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(coverage.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(coverage.retainedObservationStart, undefined);
  assert.equal(coverage.retainedObservationEnd, undefined);
  assert.equal(coverage.retainedDurationMs, undefined);
  assert.equal(coverage.retainedDurationDays, undefined);
  assert.equal(coverage.retainedObservationStartUtcDay, null);
  assert.equal(coverage.retainedObservationEndUtcDay, null);
  assert.equal(coverage.retainedDurationWholeDays, 0);
  assert.equal(JSON.stringify(coverage).includes("2026-08-20T21:53:22.761Z"), false);

  const laterBaseline = metricCoverageStatus({
    generatedAtMs,
    requestedWindowStartMs: generatedAtMs - 90 * 86_400_000,
    retainedObservationStartMs: retainedStart,
    baselineMs: Date.parse("2026-08-20T22:00:00.000Z"),
  });
  assert.equal(laterBaseline.complete, true);
  assert.equal(laterBaseline.coverage, COMMERCE_COVERAGE_COMPLETE);

  const unusable = describeRetentionCoverage({
    generatedAtMs,
    requestedWindowDays: 1,
    retainedObservationStartMs: generatedAtMs - 26 * 86_400_000,
    retainedObservationEndMs: generatedAtMs,
    retainedParseableEventCount: 2,
    integrity: {
      currentFile: { filePresent: true, parseableRecordCount: 1, unusableRecordCount: 1 },
      rotatedFile: { filePresent: true, parseableRecordCount: 1, unusableRecordCount: 0 },
    },
    baselines: {
      requestConstruction: generatedAtMs - 60_000,
    },
  });
  assert.equal(unusable.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(unusable.metrics.requestConstruction.coverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(unusable.integrityStatus, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  assert.equal(unusable.integrity.currentFile.unusableRecordCount, 1);
  assert.equal(unusable.integrity.rotatedFile.unusableRecordCount, 0);
});

test("conservative UTC day bounds never overstate retained coverage", () => {
  assert.deepEqual(conservativeRetainedUtcBounds({
    retainedObservationStartMs: Date.parse("2026-08-20T21:53:22.761Z"),
    retainedObservationEndMs: Date.parse("2026-08-21T00:21:21.579Z"),
  }), {
    retainedObservationStartUtcDay: null,
    retainedObservationEndUtcDay: null,
    retainedDurationWholeDays: 0,
  });
  assert.deepEqual(conservativeRetainedUtcBounds({
    retainedObservationStartMs: Date.parse("2026-08-01T00:00:00.000Z"),
    retainedObservationEndMs: Date.parse("2026-08-21T00:00:00.000Z"),
  }), {
    retainedObservationStartUtcDay: "2026-08-01",
    retainedObservationEndUtcDay: "2026-08-20",
    retainedDurationWholeDays: 20,
  });
  assert.deepEqual(conservativeRetainedUtcBounds({
    retainedObservationStartMs: Date.parse("2026-08-01T00:00:00.001Z"),
    retainedObservationEndMs: Date.parse("2026-08-21T00:00:00.000Z"),
  }), {
    retainedObservationStartUtcDay: "2026-08-02",
    retainedObservationEndUtcDay: "2026-08-20",
    retainedDurationWholeDays: 19,
  });
});

test("two rotations erase an older construction event and keep the 90-day zero unknown", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-rotation-erase-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    maxBytes: 1,
    retentionSegments: 2,
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });

  function emit({ requestPath, query = {}, status, ip, userAgent = "Agent402/1.0" }) {
    const listeners = new Map();
    telemetry.middleware({
      path: requestPath,
      url: requestPath,
      method: "GET",
      headers: { "user-agent": userAgent },
      query,
      ip,
      socket: {},
    }, {
      statusCode: status,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    }, () => {});
    listeners.get("finish")?.();
  }

  emit({
    requestPath: "/extract",
    query: { url: "https://example.com" },
    status: 402,
    ip: "203.0.113.101",
  });
  await telemetry.flush();
  const afterFirst = await readFile(telemetry.paths.currentPath, "utf8");
  assert.match(afterFirst, /"requestConstruction":"constructed"/);

  emit({
    requestPath: "/openapi.json",
    status: 200,
    ip: "203.0.113.102",
  });
  await telemetry.flush();
  emit({
    requestPath: "/openapi.json",
    status: 200,
    ip: "203.0.113.103",
  });
  await telemetry.flush();

  const current = await readFile(telemetry.paths.currentPath, "utf8");
  const rotated = await readFile(telemetry.paths.rotatedPath, "utf8");
  assert.equal(current.includes('"requestConstruction":"constructed"'), false);
  assert.equal(rotated.includes('"requestConstruction":"constructed"'), false);

  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.constructedRequestEvents, 0);
  assert.equal(snapshot.constructedRequestActors, 0);
  assert.equal(snapshot.windowDays, 90);
  assert.equal(snapshot.requestedWindowDays, 90);
  assert.equal(snapshot.requestedWindowComplete, false);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.coverage.metrics.requestConstruction.coverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.ok(snapshot.retainedParseableEventCount >= 1);
  assert.equal(JSON.stringify(snapshot).includes("203.0.113."), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("incomplete 90-day coverage reports retained bounds and does not treat a zero as a full-window result", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-21T12:00:00Z") });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-incomplete-90d-"));
  const start = "2026-08-20T21:53:22.761Z";
  const end = "2026-08-21T00:21:21.579Z";
  await seedEventFiles(dataDir, {
    rotated: [privacySafeEvent({
      ts: start,
      requestConstruction: "not_measured",
      route: "/openapi.json",
      kind: "discovery",
      matched: true,
      queryKeys: [],
      status: 200,
      result: "discovery",
    })],
    current: [privacySafeEvent({
      ts: end,
      actor: "bbbbbbbbbbbbbbbbbbbbbbbb",
      requestConstruction: "not_measured",
      route: "/openapi.json",
      kind: "discovery",
      matched: true,
      queryKeys: [],
      status: 200,
      result: "discovery",
    })],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: "2026-08-13T16:25:03.766Z",
  });
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.windowDays, 90);
  assert.equal(snapshot.constructedRequestEvents, 0);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.requestedWindowComplete, false);
  assert.equal(snapshot.coverage.retainedParseableEventCount, 2);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assertPublicOutputHidesExactTiming(snapshot, [
    start,
    end,
    Date.parse(start),
    Date.parse(end),
    "21:53:22.761",
    "00:21:21.579",
  ]);
  await rm(dataDir, { recursive: true, force: true });
});

test("complete short-window coverage can honestly report a retained zero", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-complete-short-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const end = new Date(now - 1000).toISOString();
  await seedEventFiles(dataDir, {
    rotated: [privacySafeEvent({
      ts: start,
      requestConstruction: "not_measured",
      route: "/openapi.json",
      kind: "discovery",
      matched: true,
      queryKeys: [],
      status: 200,
      result: "discovery",
    })],
    current: [privacySafeEvent({
      ts: end,
      actor: "bbbbbbbbbbbbbbbbbbbbbbbb",
      requestConstruction: "not_measured",
      route: "/skill.md",
      kind: "discovery",
      matched: true,
      queryKeys: [],
      status: 200,
      result: "discovery",
    })],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.windowDays, 1);
  assert.equal(snapshot.requestedWindowComplete, true);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.constructedRequestEvents, 0);
  assert.equal(snapshot.coverage.metrics.requestConstruction.complete, true);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(Object.hasOwn(snapshot, "retainedObservationStart"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("a metric baseline later than retained start can be complete while the requested window is not", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-metric-baseline-"));
  const now = Date.now();
  const retainedStart = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const constructionSince = new Date(now - 60 * 60 * 1000).toISOString();
  const retainedEnd = new Date(now - 1000).toISOString();
  await seedEventFiles(dataDir, {
    current: [
      privacySafeEvent({
        ts: retainedStart,
        requestConstruction: "not_measured",
        route: "/openapi.json",
        kind: "discovery",
        matched: true,
        queryKeys: [],
        status: 200,
        result: "discovery",
      }),
      privacySafeEvent({
        ts: retainedEnd,
        actor: "bbbbbbbbbbbbbbbbbbbbbbbb",
        requestConstruction: "not_measured",
        route: "/openapi.json",
        kind: "discovery",
        matched: true,
        queryKeys: [],
        status: 200,
        result: "discovery",
      }),
    ],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: constructionSince,
  });
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.requestedWindowComplete, false);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.coverage.metrics.requestConstruction.complete, true);
  assert.equal(snapshot.coverage.metrics.requestConstruction.baseline, constructionSince);
  assert.equal(snapshot.constructedRequestEvents, 0);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  await rm(dataDir, { recursive: true, force: true });
});

test("empty retained files are unknown_for_full_window rather than a complete-window zero", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-empty-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: "2026-08-13T16:25:03.766Z",
  });
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.constructedRequestEvents, 0);
  assert.equal(snapshot.externalEvents, 0);
  assert.equal(snapshot.requestedWindowComplete, false);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.coverage.retainedParseableEventCount, 0);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.present, false);
  assert.equal(snapshot.coverage.integrity.rotatedFile.present, false);
  assert.equal(snapshot.coverage.retainedDurationWholeDays, null);
  assertPublicOutputHidesExactTiming(snapshot, []);
  await rm(dataDir, { recursive: true, force: true });
});

test("corrupt lines in an otherwise complete window force unknown coverage without exposing payloads", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-integrity-straddle-"));
  const now = Date.now();
  const beforeBoundary = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const afterBoundary = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const nearNow = new Date(now - 1000).toISOString();
  const badTimestamp = "not-a-timestamp-ZZZ-1919";
  const malformed = "{not-json-integrity-canary";
  const missingTs = { ...discoveryEvent(afterBoundary, "bbbbbbbbbbbbbbbbbbbbbbbb") };
  delete missingTs.ts;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(dataDir, "commerce-events.1.ndjson"),
    [
      JSON.stringify(discoveryEvent(beforeBoundary)),
      malformed,
      "[]",
      JSON.stringify(constructedCrawlerEvent(afterBoundary)),
    ].join("\n") + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    path.join(dataDir, "commerce-events.ndjson"),
    [
      JSON.stringify(discoveryEvent(nearNow, "dddddddddddddddddddddddd")),
      JSON.stringify({ ...discoveryEvent(nearNow), ts: badTimestamp }),
      JSON.stringify(null),
      "42",
      JSON.stringify(missingTs),
      `"plain-string-record"`,
    ].join("\n") + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.coverage.retainedParseableEventCount, 3);
  assert.equal(snapshot.constructedRequestEvents, 1);
  assert.equal(snapshot.agentDiscoveryObservations, 2);
  assert.equal(snapshot.coverage.integrity.rotatedFile.unusableRecordCount, 2);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 5);
  assertIntegrityUnknown(snapshot);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(malformed), false);
  assert.equal(serialized.includes(badTimestamp), false);
  assert.equal(serialized.includes("ZZZ-1919"), false);
  assert.equal(serialized.includes("plain-string-record"), false);
  assert.equal(serialized.includes("Unexpected"), false);
  assert.equal(serialized.includes("{not-json"), false);
  assertPublicOutputHidesExactTiming(snapshot, [
    beforeBoundary,
    afterBoundary,
    nearNow,
    Date.parse(beforeBoundary),
    Date.parse(afterBoundary),
    Date.parse(nearNow),
  ]);
  await rm(dataDir, { recursive: true, force: true });
});

test("invalid timestamps and non-object records cannot support a complete window", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-invalid-ts-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const end = new Date(now - 1000).toISOString();
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(dataDir, "commerce-events.ndjson"),
    [
      JSON.stringify(discoveryEvent(start)),
      JSON.stringify({ ...discoveryEvent(end), ts: "" }),
      JSON.stringify({ ...discoveryEvent(end), ts: null }),
      "true",
      JSON.stringify(discoveryEvent(end, "bbbbbbbbbbbbbbbbbbbbbbbb")),
    ].join("\n") + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.coverage.retainedParseableEventCount, 2);
  assert.ok(snapshot.coverage.integrity.currentFile.unusableRecordCount >= 3);
  assertIntegrityUnknown(snapshot);
  await rm(dataDir, { recursive: true, force: true });
});

test("construction and discovery counts match coverage across the externalSince cutoff", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-cross-baseline-"));
  const now = Date.now();
  const retainedStart = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const constructionSince = new Date(now - 4 * 60 * 60 * 1000).toISOString();
  const discoveryTs = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const constructionBeforeExternal = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const externalSince = new Date(now - 60 * 60 * 1000).toISOString();
  const constructionAfterExternal = new Date(now - 30 * 60 * 1000).toISOString();
  await seedEventFiles(dataDir, {
    rotated: [
      discoveryEvent(retainedStart),
      discoveryEvent(discoveryTs, "bbbbbbbbbbbbbbbbbbbbbbbb"),
    ],
    current: [
      constructedCrawlerEvent(constructionBeforeExternal),
      constructedCrawlerEvent(constructionAfterExternal, "ffffffffffffffffffffffff"),
    ],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    externalSince,
    requestConstructionSince: constructionSince,
    agentDiscoverySince: retainedStart,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.constructedRequestEvents, 2);
  assert.equal(snapshot.constructedRequestActors, 2);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.coverage.metrics.requestConstruction.complete, true);
  assert.equal(snapshot.coverage.metrics.requestConstruction.baseline, constructionSince);
  assert.equal(snapshot.coverage.metrics.requestConstruction.observationStart, constructionSince);
  assert.equal(snapshot.agentDiscoveryObservations, 3);
  assert.equal(snapshot.coverage.metrics.agentDiscovery.coverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.externalEvents, 0);
  assert.equal(snapshot.requestedWindowComplete, true);
  assert.equal(snapshot.coverage.metrics.external.observationStart, externalSince);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  await rm(dataDir, { recursive: true, force: true });
});

test("metrics still clipped by externalSince include that cutoff in coverage", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-mcp-cutoff-"));
  const now = Date.now();
  const retainedStart = new Date(now - 4 * 60 * 60 * 1000).toISOString();
  const mcpSince = retainedStart;
  const probeBeforeExternal = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const externalSince = new Date(now - 60 * 60 * 1000).toISOString();
  await seedEventFiles(dataDir, {
    current: [
      discoveryEvent(retainedStart),
      mcpProbeEvent(probeBeforeExternal),
    ],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    externalSince,
    mcpTransportProbeSince: mcpSince,
    agentDiscoverySince: retainedStart,
    requestConstructionSince: retainedStart,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.mcpTransportProbeEvents, 0);
  assert.equal(snapshot.coverage.metrics.mcpTransportProbe.baseline, mcpSince);
  assert.equal(snapshot.coverage.metrics.mcpTransportProbe.observationStart, externalSince);
  assert.equal(snapshot.coverage.metrics.mcpTransportProbe.coverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.agentDiscoveryObservations, 1);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  await rm(dataDir, { recursive: true, force: true });
});

test("one retained event does not expose exact timestamps or millisecond values", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-21T12:00:00Z") });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-one-event-privacy-"));
  const ts = "2026-08-19T13:07:41.319Z";
  const tsMs = Date.parse(ts);
  await seedEventFiles(dataDir, {
    current: [discoveryEvent(ts)],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: "2026-08-13T16:25:03.766Z",
    agentDiscoverySince: "2026-08-13T16:25:03.766Z",
  });
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.coverage.retainedParseableEventCount, 1);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.coverage.retainedDurationWholeDays, 0);
  assertPublicOutputHidesExactTiming(snapshot, [
    ts,
    tsMs,
    "13:07:41.319",
    "13:07:41",
  ]);
  await rm(dataDir, { recursive: true, force: true });
});

test("sparse retained events omit exact timing from serialized public output", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-21T12:00:00Z") });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-sparse-privacy-"));
  const first = "2026-08-18T09:14:03.447Z";
  const second = "2026-08-20T04:11:08.002Z";
  await seedEventFiles(dataDir, {
    rotated: [discoveryEvent(first)],
    current: [discoveryEvent(second, "bbbbbbbbbbbbbbbbbbbbbbbb")],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: "2026-08-13T16:25:03.766Z",
    agentDiscoverySince: "2026-08-13T16:25:03.766Z",
  });
  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.coverage.retainedParseableEventCount, 2);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assertPublicOutputHidesExactTiming(snapshot, [
    first,
    second,
    Date.parse(first),
    Date.parse(second),
    "09:14:03.447",
    "04:11:08.002",
  ]);
  await rm(dataDir, { recursive: true, force: true });
});

test("February 30 and timestamp-only objects cannot establish coverage", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-feb30-shape-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const end = new Date(now - 1000).toISOString();
  const february30 = "2026-02-30T00:00:00.000Z";
  assert.equal(Number.isFinite(Date.parse(february30)), true);
  assert.notEqual(new Date(february30).toISOString(), february30);
  const timestampOnly = { ts: end };
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(dataDir, "commerce-events.ndjson"),
    [
      JSON.stringify(discoveryEvent(start)),
      JSON.stringify({ ...discoveryEvent(end, "ffffffffffffffffffffffff"), ts: february30 }),
      JSON.stringify(timestampOnly),
      JSON.stringify({ ts: start, v: 3 }),
      JSON.stringify(discoveryEvent(end, "bbbbbbbbbbbbbbbbbbbbbbbb")),
    ].join("\n") + "\n",
    { encoding: "utf8", mode: 0o600 },
  );
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.coverage.retainedParseableEventCount, 2);
  assert.ok(snapshot.coverage.integrity.currentFile.unusableRecordCount >= 3);
  assertIntegrityUnknown(snapshot);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(february30), false);
  assert.equal(serialized.includes("2026-03-02"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("snapshot capture is atomic against a response-triggered 5 MiB rotation", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-atomic-cap-"));
  const now = Date.now();
  const retainedStart = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const constructedTs = new Date(now - 30 * 60 * 1000).toISOString();
  const maxBytes = 5 * 1024 * 1024;
  const constructed = constructedCrawlerEvent(constructedTs);
  const currentPayload = `${JSON.stringify(constructed)}\n`;
  const padBytes = Math.max(0, maxBytes - Buffer.byteLength(currentPayload));
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(dataDir, "commerce-events.1.ndjson"),
    `${JSON.stringify(discoveryEvent(retainedStart))}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await writeFile(
    path.join(dataDir, "commerce-events.ndjson"),
    `${currentPayload}${" ".repeat(padBytes)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const currentStat = await stat(path.join(dataDir, "commerce-events.ndjson"));
  assert.ok(currentStat.size >= maxBytes);
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    maxBytes,
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });
  const snapshotPromise = telemetry.snapshot({ days: 1 });
  const listeners = new Map();
  telemetry.middleware({
    path: "/openapi.json",
    url: "/openapi.json",
    method: "GET",
    headers: { "user-agent": "Agent402/1.0" },
    query: {},
    ip: "203.0.113.201",
    socket: {},
  }, {
    statusCode: 200,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  }, () => {});
  listeners.get("finish")?.();
  const snapshot = await snapshotPromise;
  await telemetry.flush();
  const storage = await telemetry.storageStatus();
  assert.equal(storage.boundedBytes, maxBytes * COMMERCE_PROSPECTIVE_SEGMENT_COUNT);
  assert.ok(storage.currentBytes >= 0);
  assert.ok(storage.rotatedBytes >= 0);
  if (
    snapshot.requestConstructionCoverage === COMMERCE_COVERAGE_COMPLETE
    || snapshot.requestedWindowCoverage === COMMERCE_COVERAGE_COMPLETE
  ) {
    assert.ok(
      snapshot.constructedRequestEvents >= 1,
      "complete coverage omitted the constructed event during rotation",
    );
  }
  assert.equal(snapshot.constructedRequestEvents, 1);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  await rm(dataDir, { recursive: true, force: true });
});

test("agentSourceDetail count inputs and coverage agree across mixed cutoffs", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-detail-cutoff-"));
  const now = Date.now();
  const retainedStart = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const detailSince = new Date(now - 4 * 60 * 60 * 1000).toISOString();
  const discoveryInDetail = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const paidBeforeExternal = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const externalSince = new Date(now - 60 * 60 * 1000).toISOString();
  const paidAfterExternal = new Date(now - 30 * 60 * 1000).toISOString();
  await seedEventFiles(dataDir, {
    rotated: [discoveryEvent(retainedStart)],
    current: [
      sourceDetailDiscoveryEvent(discoveryInDetail),
      paidSuccessEvent(paidBeforeExternal, "cccccccccccccccccccccccc"),
      paidSuccessEvent(paidAfterExternal, "dddddddddddddddddddddddd"),
    ],
  });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    externalSince,
    agentDiscoverySince: retainedStart,
    agentSourceDetailSince: detailSince,
    requestConstructionSince: retainedStart,
    credentialAttemptSince: retainedStart,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  const detail = snapshot.coverage.metrics.agentSourceDetail;
  const discoveryComponent = detail.components.discovery;
  const credentialComponent = detail.components.credentialAttempt;
  const paidComponent = detail.components.paidSuccess;
  const countedPaid = Object.values(snapshot.agentSourceDetailFunnel)
    .reduce((sum, row) => sum + Number(row.paidSuccesses || 0), 0);
  const countedCredential = Object.values(snapshot.agentSourceDetailFunnel)
    .reduce((sum, row) => sum + Number(row.credentialAttemptEvents || 0), 0);
  assert.equal(snapshot.agentSourceDetailObservations, 1);
  assert.equal(countedPaid, 1);
  assert.equal(countedCredential, 1);
  assert.equal(snapshot.agentSourceDetailFunnel["openai-user"].paidSuccesses, 1);
  assert.equal(snapshot.agentSourceDetailFunnel["openai-user"].discoveryObservations, 1);
  assert.equal(detail.coverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(detail.complete, false);
  assert.equal(discoveryComponent.coverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(paidComponent.coverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(credentialComponent.coverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(discoveryComponent.observationStart, detailSince);
  assert.equal(paidComponent.observationStart, externalSince);
  assert.equal(credentialComponent.observationStart, externalSince);
  assertCompleteIntervalIncludesCounted(
    "agentSourceDetail",
    detail.coverage,
    detail.observationStart,
    [paidAfterExternal],
    [paidBeforeExternal, paidAfterExternal],
  );
  assertCompleteIntervalIncludesCounted(
    "agentSourceDetail.paidSuccess",
    paidComponent.coverage,
    paidComponent.observationStart,
    [paidAfterExternal],
    [paidBeforeExternal, paidAfterExternal],
  );
  assertCompleteIntervalIncludesCounted(
    "agentSourceDetail.credentialAttempt",
    credentialComponent.coverage,
    credentialComponent.observationStart,
    [paidAfterExternal],
    [paidBeforeExternal, paidAfterExternal],
  );
  assertCompleteIntervalIncludesCounted(
    "agentSourceDetail.discovery",
    discoveryComponent.coverage,
    discoveryComponent.observationStart,
    [discoveryInDetail],
    [retainedStart, discoveryInDetail],
  );
  assertPublicOutputHidesExactTiming(snapshot, [
    paidBeforeExternal,
    paidAfterExternal,
    discoveryInDetail,
    "21:53:22",
  ]);
  await rm(dataDir, { recursive: true, force: true });
});

test("complete writer-emitted v3 paid-success rows can still establish coverage", async () => {
  const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => sourcedPaidSuccessEvent(end));
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestedWindowComplete, true);
  assert.equal(snapshot.byResult.paid_success, 1);
  assert.equal(snapshot.paidSuccessByProtocol.x402, 1);
  assert.equal(snapshot.paidSuccessByDiscoverySource["openai-user"], 1);
  assert.equal(snapshot.parseableCredentialAttemptEvents, 1);
  assert.equal(snapshot.settlementReferencePaidSuccesses, 1);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("near-complete paid-success missing payment fields cannot undercount while claiming complete", async () => {
  const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => {
    const row = sourcedPaidSuccessEvent(end);
    delete row.paymentPresent;
    delete row.paymentCredentialParsed;
    delete row.paymentProtocol;
    return row;
  });
  assert.equal(snapshot.coverage.retainedParseableEventCount, 1);
  assertCannotUndercountWhileClaimingComplete(snapshot, "missing paymentPresent/credential/protocol");
  assert.equal(snapshot.byResult?.paid_success || 0, 0);
  await rm(dataDir, { recursive: true, force: true });
});

const PAYMENT_SHAPE_MUTATIONS = [
  ["missing paymentPresent", (row) => omitField(row, "paymentPresent")],
  ["wrong-type paymentPresent string", (row) => ({ ...row, paymentPresent: "true" })],
  ["wrong-type paymentPresent number", (row) => ({ ...row, paymentPresent: 1 })],
  ["falsy wrong-type paymentPresent", (row) => ({ ...row, paymentPresent: 0 })],
  ["missing paymentCredentialParsed", (row) => omitField(row, "paymentCredentialParsed")],
  ["wrong-type paymentCredentialParsed", (row) => ({ ...row, paymentCredentialParsed: "true" })],
  ["missing paymentProtocol", (row) => omitField(row, "paymentProtocol")],
  ["wrong-type paymentProtocol", (row) => ({ ...row, paymentProtocol: 1 })],
  ["invalid paymentProtocol token", (row) => ({ ...row, paymentProtocol: "http" })],
  ["missing protocolsOffered", (row) => omitField(row, "protocolsOffered")],
  ["wrong-type protocolsOffered", (row) => ({ ...row, protocolsOffered: "x402" })],
  ["missing replayed", (row) => omitField(row, "replayed")],
  ["wrong-type replayed", (row) => ({ ...row, replayed: 1 })],
  ["missing paymentFailureCode", (row) => omitField(row, "paymentFailureCode")],
  ["wrong-type paymentFailureCode", (row) => ({ ...row, paymentFailureCode: 1 })],
];

test("missing or mistyped payment classification fields cannot claim complete", async () => {
  for (const [label, mutate] of PAYMENT_SHAPE_MUTATIONS) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => mutate(sourcedPaidSuccessEvent(end)));
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    await rm(dataDir, { recursive: true, force: true });
  }
});

const CONSTRUCTION_SHAPE_MUTATIONS = [
  ["missing requestConstruction", (row) => omitField(row, "requestConstruction")],
  ["wrong-type requestConstruction", (row) => ({ ...row, requestConstruction: true })],
  ["invalid requestConstruction token", (row) => ({ ...row, requestConstruction: "Constructed" })],
  ["missing requestConstructionRequiredKeyCount", (row) => omitField(row, "requestConstructionRequiredKeyCount")],
  ["wrong-type requestConstructionRequiredKeyCount", (row) => ({ ...row, requestConstructionRequiredKeyCount: "1" })],
  ["missing queryKeys", (row) => omitField(row, "queryKeys")],
  ["wrong-type queryKeys", (row) => ({ ...row, queryKeys: "url" })],
];

test("missing or mistyped construction inputs cannot undercount while claiming complete", async () => {
  for (const [label, mutate] of CONSTRUCTION_SHAPE_MUTATIONS) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => mutate(constructedCrawlerEvent(end)));
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    assert.equal(snapshot.constructedRequestEvents, 0, `${label} must not count as constructed`);
    await rm(dataDir, { recursive: true, force: true });
  }
});

const SETTLEMENT_SHAPE_MUTATIONS = [
  ["missing settlementReference", (row) => omitField(row, "settlementReference")],
  ["wrong-type settlementReference", (row) => ({ ...row, settlementReference: 1 })],
  ["missing settlementAmountAtomic", (row) => omitField(row, "settlementAmountAtomic")],
  ["wrong-type settlementAmountAtomic", (row) => ({ ...row, settlementAmountAtomic: 10000 })],
  ["missing settlementNetwork", (row) => omitField(row, "settlementNetwork")],
  ["wrong-type settlementNetwork", (row) => ({ ...row, settlementNetwork: ["eip155:8453"] })],
  ["missing settlementCurrency", (row) => omitField(row, "settlementCurrency")],
  ["wrong-type settlementCurrency", (row) => ({ ...row, settlementCurrency: true })],
];

test("missing or mistyped settlement inputs cannot undercount while claiming complete", async () => {
  for (const [label, mutate] of SETTLEMENT_SHAPE_MUTATIONS) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => mutate(settledPaidSuccessEvent(end)));
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    assert.equal(snapshot.settlementReferencePaidSuccesses, 0, `${label} must not count settlement`);
    await rm(dataDir, { recursive: true, force: true });
  }
});

const ACTOR_SOURCE_SHAPE_MUTATIONS = [
  ["missing actor", (row) => omitField(row, "actor")],
  ["wrong-type actor", (row) => ({ ...row, actor: 1 })],
  ["missing originClass", (row) => omitField(row, "originClass")],
  ["wrong-type originClass", (row) => ({ ...row, originClass: 1 })],
  ["missing agentDiscoverySource", (row) => omitField(row, "agentDiscoverySource")],
  ["wrong-type agentDiscoverySource", (row) => ({ ...row, agentDiscoverySource: 1 })],
  ["missing paymentActor", (row) => omitField(row, "paymentActor")],
  ["wrong-type paymentActor", (row) => ({ ...row, paymentActor: 1 })],
  ["missing paymentIdentifier", (row) => omitField(row, "paymentIdentifier")],
  ["wrong-type paymentIdentifier", (row) => ({ ...row, paymentIdentifier: true })],
];

test("missing or mistyped actor and source fields cannot undercount while claiming complete", async () => {
  for (const [label, mutate] of ACTOR_SOURCE_SHAPE_MUTATIONS) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => mutate(sourcedPaidSuccessEvent(end)));
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    await rm(dataDir, { recursive: true, force: true });
  }
});

const WRITER_AGENT_DISCOVERY_SOURCES = [
  "agent402",
  "coinbase-bazaar",
  "circle-agent-marketplace",
  "mcp-registry",
  "smithery",
  "glama",
  "mppscan",
  "mpp-ecosystem",
  "agentcash",
  "a2a-ecosystem",
  "openai-search",
  "openai-user",
  "openai-training",
  "anthropic-search",
  "anthropic-user",
  "anthropic-training",
  "perplexity-search",
  "perplexity-user",
  "google-vertex-agent",
  "generic-agent-indexer",
  "agent-skills",
  "agentictrade",
  "agentverse",
  "aws-agentcore",
  "claude-code-marketplace",
  "goose-native",
];

const WRITER_PAYMENT_FAILURE_CODES = [
  "missing_required_input",
  "extension_mismatch",
  "payment_terms_mismatch",
  "signature_invalid",
  "payment_expired",
  "payment_replay_rejected",
  "insufficient_funds",
  "payment_service_unavailable",
  "payment_verification_failed",
  "request_binding_conflict",
  "application_validation_failed",
  "unknown_failure",
];

const WRITER_ROUTE_PATHS = [
  "/",
  "/healthz",
  "/.well-known/x402",
  "/.well-known/x402.json",
  "/x402.json",
  "/api/x402",
  "/.well-known/402index-verify.txt",
  "/.well-known/glama.json",
  "/.well-known/agent-card.json",
  "/.well-known/agent.json",
  "/llms.txt",
  "/skill.md",
  "/SKILL.md",
  "/.well-known/skills",
  "/.well-known/skills/",
  "/.well-known/skills/index.json",
  "/.well-known/skills/web-extract",
  "/.well-known/skills/web-extract/SKILL.md",
  "/.well-known/skills/page-change",
  "/.well-known/skills/page-change/SKILL.md",
  "/.well-known/skills/explicit-record",
  "/.well-known/skills/explicit-record/SKILL.md",
  "/robots.txt",
  "/sitemap.xml",
  "/openapi.json",
  "/openapi.yaml",
  "/swagger.json",
  "/v0/cards.json",
  "/api/actions",
  "/a2a",
  "/a2a/message:send",
  "/v0/commerce-demand.json",
  "/schemas/platform-health-card-v0.json",
  "/schemas/wallet-policy-conformance-v1.json",
  "/schemas/stateful-wallet-policy-conformance-v1.json",
  "/radar",
  "/platforms",
  "/platforms/methodology",
  "/alerts",
  "/extract",
  "/extract/batch",
  "/read",
  "/scan",
  "/schemaforge",
  "/enrich",
  "/wallet-enrich",
  "/deep-audit",
  "/defi/morpho-position",
  "/defi/morpho-protection",
  "/defi/morpho-market-underwrite",
  "/defi/morpho-preliquidation-replay",
  "/work/opportunity-preflight",
  "/distribution/agent-discoverability-audit",
  "/commerce/payment-offer-preflight",
  "/commerce/seller-integrity-audit",
  "/commerce/referral-recheck",
  "/commerce/caller-result-feedback",
  "/commerce/contract-qualified-search",
  "/commerce/settlement-proof",
  "/chain/transaction-receipt",
  "/chain/solana-transaction-receipt",
  "/security/wallet-policy-conformance",
  "/security/stateful-wallet-policy-conformance",
  "/gateway/commerce/payment-offer-preflight",
  "/mcp",
  "/platforms/gofrantic",
  "/go/topify",
  "/go/manychat",
  "/go/other",
  "/mcp/sse",
  "/mcp/messages",
  "/mcp/tools",
  "/mcp/events",
  "/mcp/private-token",
  "/morpho/0x4352cc849b33a936ad93bb109afdec1c89653b4f",
  "/someone@example.com/private",
  "/integrations/the402/webhook",
  "//",
  `/${"a".repeat(40)}/extra`,
];

const PUBLIC_SNAPSHOT_MAX_CHARS = 65_536;

function challengeWithFailureCode(ts, paymentFailureCode, actor = "eeeeeeeeeeeeeeeeeeeeeeee") {
  return {
    ...constructedCrawlerEvent(ts, actor),
    originClass: "external",
    paymentPresent: true,
    paymentCredentialParsed: true,
    paymentProtocol: "x402",
    paymentActor: "abababababababababababab",
    paymentFailureCode,
  };
}

function eventForClassifiedRoute(classified, ts, actor = "dddddddddddddddddddddddd") {
  const unmatched = classified.kind === "unmatched";
  const paid = classified.kind === "paid";
  const status = paid ? 402 : unmatched ? 404 : 200;
  return privacySafeEvent({
    ts,
    actor,
    originClass: "external",
    agentDiscoverySource: null,
    route: classified.route,
    kind: classified.kind,
    matched: classified.matched,
    queryKeys: [],
    requestConstruction: "not_measured",
    status,
    result: classifyCommerceResult({
      route: classified.route,
      kind: classified.kind,
      matched: classified.matched,
      paymentPresent: false,
      status,
    }),
  });
}

async function assertAdversarialLabelUnusable(label, mutate, leakedValues) {
  const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => mutate(end));
  const serialized = JSON.stringify(snapshot);
  assertCannotUndercountWhileClaimingComplete(snapshot, label);
  assert.ok(serialized.length < PUBLIC_SNAPSHOT_MAX_CHARS, `${label} inflated public snapshot to ${serialized.length}`);
  for (const value of leakedValues) {
    assert.equal(serialized.includes(value), false, `${label} leaked into public output`);
  }
  await rm(dataDir, { recursive: true, force: true });
  return serialized.length;
}

test("legacy and partial rows cannot establish full-window completeness", async () => {
  const cases = [
    ["v2 row", (end) => ({ ...sourcedPaidSuccessEvent(end), v: 2 })],
    ["v1 row", (end) => ({ ...sourcedPaidSuccessEvent(end), v: 1 })],
    ["unversioned row", (end) => omitField(sourcedPaidSuccessEvent(end), "v")],
    ["old minimal v3 subset", (end) => {
      const full = sourcedPaidSuccessEvent(end);
      return {
        v: 3,
        id: full.id,
        ts: full.ts,
        actor: full.actor,
        originClass: full.originClass,
        method: full.method,
        route: full.route,
        kind: full.kind,
        matched: full.matched,
        status: full.status,
        result: full.result,
      };
    }],
    ["missing durationMs", (end) => omitField(sourcedPaidSuccessEvent(end), "durationMs")],
    ["wrong-type durationMs", (end) => ({ ...sourcedPaidSuccessEvent(end), durationMs: "1" })],
  ];
  for (const [label, mutate] of cases) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith(mutate);
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("arbitrary private route, source, and failure labels cannot become public keys", async () => {
  const privateRoute = "/internal/private-ledger/employees";
  const privateSource = "private-customer-index";
  const privateFailure = "raw_facilitator_stderr";
  await assertAdversarialLabelUnusable(
    "arbitrary private route",
    (end) => ({ ...discoveryEvent(end), route: privateRoute }),
    [privateRoute, "private-ledger", "employees"],
  );
  await assertAdversarialLabelUnusable(
    "arbitrary private source",
    (end) => ({ ...discoveryEvent(end), agentDiscoverySource: privateSource }),
    [privateSource],
  );
  await assertAdversarialLabelUnusable(
    "arbitrary private failure code",
    (end) => challengeWithFailureCode(end, privateFailure),
    [privateFailure],
  );
});

test("100000-character route, source, and failure values cannot establish coverage or inflate output", async () => {
  const hugeRoute = `/${"a".repeat(100_000)}`;
  const hugeSource = "x".repeat(100_000);
  const hugeFailure = "f".repeat(100_000);
  const hugeQueryKey = "q".repeat(100_000);
  const sizes = [];
  sizes.push(await assertAdversarialLabelUnusable(
    "100000-character route",
    (end) => ({ ...discoveryEvent(end), route: hugeRoute }),
    [hugeRoute, "a".repeat(64), `/${"a".repeat(40)}/*`],
  ));
  sizes.push(await assertAdversarialLabelUnusable(
    "100000-character source",
    (end) => ({ ...discoveryEvent(end), agentDiscoverySource: hugeSource }),
    [hugeSource, "x".repeat(40)],
  ));
  sizes.push(await assertAdversarialLabelUnusable(
    "100000-character failure code",
    (end) => challengeWithFailureCode(end, hugeFailure),
    [hugeFailure, "f".repeat(40)],
  ));
  sizes.push(await assertAdversarialLabelUnusable(
    "100000-character query key",
    (end) => ({ ...discoveryEvent(end), queryKeys: [hugeQueryKey] }),
    [hugeQueryKey, "q".repeat(40)],
  ));
  assert.ok(Math.max(...sizes) < PUBLIC_SNAPSHOT_MAX_CHARS);
});

test("every legitimate writer-emitted vocabulary value still passes", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-writer-vocab-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  const end = new Date(now - 1000).toISOString();
  const events = [discoveryEvent(start)];
  const acceptedRoutes = new Set();

  events.push(privacySafeEvent({
    ts: end,
    actor: "bbbbbbbbbbbbbbbbbbbbbbbb",
    originClass: "external",
    agentDiscoverySource: null,
    route: "/openapi.json",
    kind: "discovery",
    matched: true,
    queryKeys: [],
    requestConstruction: "not_measured",
    status: 200,
    result: "discovery",
  }));
  for (const source of WRITER_AGENT_DISCOVERY_SOURCES) {
    events.push(privacySafeEvent({
      ts: end,
      actor: "cccccccccccccccccccccccc",
      originClass: "crawler",
      agentDiscoverySource: source,
      route: "/openapi.json",
      kind: "discovery",
      matched: true,
      queryKeys: [],
      requestConstruction: "not_measured",
      status: 200,
      result: "discovery",
    }));
  }

  for (const requestPath of WRITER_ROUTE_PATHS) {
    const classified = classifyCommerceRoute(requestPath);
    if (classified.kind === "excluded") continue;
    acceptedRoutes.add(classified.route);
    events.push(eventForClassifiedRoute(classified, end));
  }

  for (const code of WRITER_PAYMENT_FAILURE_CODES) {
    events.push(challengeWithFailureCode(end, code));
  }

  await seedEventFiles(dataDir, { current: events });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
    credentialAttemptSince: start,
    settlementEvidenceSince: start,
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(snapshot.coverage.retainedParseableEventCount, events.length);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestedWindowComplete, true);
  for (const source of WRITER_AGENT_DISCOVERY_SOURCES) {
    assert.ok(
      Number(snapshot.agentDiscoveryBySource[source] || 0) >= 1,
      `writer source ${source} missing from snapshot`,
    );
  }
  for (const route of acceptedRoutes) {
    const present = snapshot.byRoute[route]
      || snapshot.agentDiscoveryByRoute[route]
      || snapshot.unmatchedRequests[route]
      || snapshot.mcpTransportProbeByRoute[route];
    assert.ok(Number(present || 0) >= 1, `writer route ${route} missing from snapshot`);
  }
  for (const code of WRITER_PAYMENT_FAILURE_CODES) {
    assert.equal(snapshot.credentialAttemptByFailureCode[code], 1, `writer failure ${code} missing`);
  }
  assert.equal(
    snapshot.credentialAttemptByFailureEvidence.not_retained,
    WRITER_PAYMENT_FAILURE_CODES.length,
  );
  assert.equal(snapshot.credentialAttemptByFailureEvidence.generic_402, undefined);
  const serialized = JSON.stringify(snapshot);
  assert.ok(serialized.length < PUBLIC_SNAPSHOT_MAX_CHARS * 4);
  await rm(dataDir, { recursive: true, force: true });
});

test("classifier outputs are exactly the retained writer vocabularies", () => {
  const classifierSources = [
    classifyAgentDiscoverySource("Agent402/1.0"),
    classifyAgentDiscoverySource("Coinbase CDP x402 Bazaar Indexer"),
    classifyAgentDiscoverySource("Circle x402 Agent Marketplace"),
    classifyAgentDiscoverySource("ModelContextProtocol MCP-Registry/1.0"),
    classifyAgentDiscoverySource("Smithery crawler"),
    classifyAgentDiscoverySource("Glama MCP Connector Indexer"),
    classifyAgentDiscoverySource("mppscan"),
    classifyAgentDiscoverySource("Tempo payment mpp client"),
    classifyAgentDiscoverySource("AgentCash/1.0"),
    classifyAgentDiscoverySource("A2A Agent-Card fetcher"),
    classifyAgentDiscoverySource("compatible; OAI-SearchBot/1.4"),
    classifyAgentDiscoverySource("compatible; ChatGPT-User/1.0"),
    classifyAgentDiscoverySource("compatible; GPTBot/1.4"),
    classifyAgentDiscoverySource("Claude-SearchBot/1.0"),
    classifyAgentDiscoverySource("Claude-User/1.0"),
    classifyAgentDiscoverySource("ClaudeBot/1.0"),
    classifyAgentDiscoverySource("compatible; PerplexityBot/1.0"),
    classifyAgentDiscoverySource("compatible; Perplexity-User/1.0"),
    classifyAgentDiscoverySource("Google-CloudVertexBot/1.0"),
    classifyAgentDiscoverySource("ExampleBot/1.0"),
    classifyDeclaredAgentDiscoverySource("agent-skills-v1"),
    classifyDeclaredAgentDiscoverySource("agentictrade-v1"),
    classifyDeclaredAgentDiscoverySource("agentverse-a2a-v1"),
    classifyDeclaredAgentDiscoverySource("aws-agentcore-v1"),
    classifyDeclaredAgentDiscoverySource("agentcash-v1"),
    classifyDeclaredAgentDiscoverySource("claude-code-marketplace-v1"),
    classifyDeclaredAgentDiscoverySource("goose-native-v1"),
  ];
  for (const source of classifierSources) {
    assert.equal(WRITER_AGENT_DISCOVERY_SOURCES.includes(source), true, source);
  }
  assert.equal(classifyAgentDiscoverySource("Mozilla/5.0"), null);
  assert.equal(classifyDeclaredAgentDiscoverySource("unknown-client"), null);

  const classifierFailureCodes = [
    classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: [] }),
    classifyPaymentFailureCode({ route: "/enrich", status: 402, queryKeys: ["url"] }),
    classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: ["url"], error: "extension_echo_mismatch" }),
    classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: ["url"], error: "no matching payment requirements" }),
    classifyPaymentFailureCode({ route: "/wallet-enrich", status: 402, queryKeys: ["wallet"], error: "authorization signature mismatch" }),
    classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: ["url"], error: "expired" }),
    classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: ["url"], error: "already used nonce" }),
    classifyPaymentFailureCode({ route: "/extract", status: 402, queryKeys: ["url"], error: "insufficient funds" }),
    classifyPaymentFailureCode({ route: "/extract", status: 503, queryKeys: ["url"] }),
    classifyPaymentFailureCode({ route: "/extract", status: 409, queryKeys: ["url"] }),
    classifyPaymentFailureCode({ route: "/extract", status: 400, queryKeys: ["url"] }),
    classifyPaymentFailureCode({ route: "/extract", status: 200, queryKeys: [] }),
  ];
  for (const code of classifierFailureCodes) {
    assert.equal(code === null || WRITER_PAYMENT_FAILURE_CODES.includes(code), true, code);
  }

  assert.equal(classifyCommerceRoute("/internal/private-ledger/employees").route, "/internal/*");
  assert.notEqual(
    classifyCommerceRoute("/internal/private-ledger/employees").route,
    "/internal/private-ledger/employees",
  );
  for (const requestPath of WRITER_ROUTE_PATHS) {
    const classified = classifyCommerceRoute(requestPath);
    assert.ok(classified.route.length <= 64, classified.route);
    assert.equal(classified.route.startsWith("/"), true);
  }
});

test("middleware query-key names stay canonical, bounded, and coverage-comparable", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-query-key-write-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  await seedEventFiles(dataDir, { current: [discoveryEvent(start)] });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
    credentialAttemptSince: start,
    settlementEvidenceSince: start,
  });

  const legitimate64 = "a".repeat(64);
  const collidingOverlong = `${legitimate64}b`;
  const otherOverlong = "z".repeat(65);
  const secretValue = "do-not-publish-query-value";
  const listeners = new Map();
  telemetry.middleware({
    path: "/extract",
    url: "/extract",
    method: "GET",
    headers: { "user-agent": "Agent402/1.0" },
    query: {
      "": secretValue,
      [collidingOverlong]: secretValue,
      [otherOverlong]: secretValue,
      [legitimate64]: "keep",
      url: "https://example.com/path?secret=do-not-publish",
    },
    ip: "203.0.113.77",
    socket: {},
  }, {
    statusCode: 402,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  }, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  const written = raw.trim().split("\n").map((line) => JSON.parse(line)).at(-1);
  assert.equal(written.requestConstruction, "constructed");
  assert.equal(written.requestConstructionRequiredKeyCount, 1);
  assert.deepEqual(written.queryKeys, [legitimate64, "url"]);
  assert.equal(written.queryKeys.includes(""), false);
  assert.equal(written.queryKeys.includes(collidingOverlong), false);
  assert.equal(written.queryKeys.includes(otherOverlong), false);
  assert.equal(written.queryKeys.includes("z".repeat(64)), false);
  assert.equal(new Set(written.queryKeys).size, written.queryKeys.length);
  assert.ok(written.queryKeys.length <= 20);
  assert.equal(raw.includes(collidingOverlong), false);
  assert.equal(raw.includes(otherOverlong), false);
  assert.equal(raw.includes(secretValue), false);
  assert.equal(raw.includes("do-not-publish"), false);

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestedWindowComplete, true);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.constructedRequestEvents, 1);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(collidingOverlong), false);
  assert.equal(serialized.includes(otherOverlong), false);
  assert.equal(serialized.includes(secretValue), false);
  assert.equal(serialized.includes("do-not-publish"), false);
  assert.ok(serialized.length < PUBLIC_SNAPSHOT_MAX_CHARS);
  await rm(dataDir, { recursive: true, force: true });
});

test("middleware query-key normalization never exceeds its retained cap", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-query-key-cap-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  await seedEventFiles(dataDir, { current: [discoveryEvent(start)] });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
    credentialAttemptSince: start,
    settlementEvidenceSince: start,
  });

  const validQuery = Object.fromEntries([
    ["url", "https://example.com/resource"],
    ...Array.from({ length: 20 }, (_, index) => [`key${String(index).padStart(2, "0")}`, "value"]),
  ]);
  const overlong = "x".repeat(65);
  const listeners = new Map();
  telemetry.middleware({
    path: "/extract",
    url: "/extract",
    method: "GET",
    headers: { "user-agent": "Agent402/1.0" },
    query: { "": "invalid", [overlong]: "invalid", ...validQuery },
    ip: "203.0.113.78",
    socket: {},
  }, {
    statusCode: 402,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  }, () => {});
  listeners.get("finish")?.();
  await telemetry.flush();

  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  const written = raw.trim().split("\n").map((line) => JSON.parse(line)).at(-1);
  assert.equal(written.queryKeys.length, 20);
  assert.equal(written.queryKeys.includes(""), false);
  assert.equal(written.queryKeys.includes(overlong), false);
  assert.equal(written.queryKeys.includes("url"), false);
  assert.equal(new Set(written.queryKeys).size, 20);

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.constructedRequestEvents, 1);
  assert.equal(JSON.stringify(snapshot).includes(overlong), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("nonhex, uppercase, wrong-version, and extreme identifiers cannot establish coverage", async () => {
  const cases = [
    ["nonhex actor", (end) => ({ ...sourcedPaidSuccessEvent(end), actor: "gggggggggggggggggggggggg" }), ["gggggggggggggggggggggggg"]],
    ["uppercase actor", (end) => ({ ...sourcedPaidSuccessEvent(end), actor: "AAAAAAAAAAAAAAAAAAAAAAAA" }), ["AAAAAAAAAAAAAAAAAAAAAAAA"]],
    ["short actor", (end) => ({ ...sourcedPaidSuccessEvent(end), actor: "aaaaaaaaaaaaaaaaaaaaaaa" }), []],
    ["long actor", (end) => ({ ...sourcedPaidSuccessEvent(end), actor: "aaaaaaaaaaaaaaaaaaaaaaaaa" }), ["aaaaaaaaaaaaaaaaaaaaaaaaa"]],
    ["nonhex paymentActor", (end) => ({ ...sourcedPaidSuccessEvent(end), paymentActor: "xyzxyzxyzxyzxyzxyzxyzxyz" }), ["xyzxyzxyzxyzxyzxyzxyzxyz"]],
    ["uppercase paymentActor", (end) => ({ ...sourcedPaidSuccessEvent(end), paymentActor: "ABABABABABABABABABABABAB" }), ["ABABABABABABABABABABABAB"]],
    ["nonhex paymentIdentifier", (end) => ({ ...sourcedPaidSuccessEvent(end), paymentIdentifier: "zzzzzzzzzzzzzzzzzzzzzzzz" }), ["zzzzzzzzzzzzzzzzzzzzzzzz"]],
    ["uppercase paymentIdentifier", (end) => ({ ...sourcedPaidSuccessEvent(end), paymentIdentifier: "CDCDCDCDCDCDCDCDCDCDCDCD" }), ["CDCDCDCDCDCDCDCDCDCDCDCD"]],
    ["uppercase event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" }), ["AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"]],
    ["uuid v1 event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa" }), ["aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa"]],
    ["uuid v3 event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "aaaaaaaa-aaaa-3aaa-8aaa-aaaaaaaaaaaa" }), ["aaaaaaaa-aaaa-3aaa-8aaa-aaaaaaaaaaaa"]],
    ["uuid v5 event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa" }), ["aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa"]],
    ["wrong-variant event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "aaaaaaaa-aaaa-4aaa-0aaa-aaaaaaaaaaaa" }), ["aaaaaaaa-aaaa-4aaa-0aaa-aaaaaaaaaaaa"]],
    ["nil event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "00000000-0000-0000-0000-000000000000" }), []],
    ["empty actor", (end) => ({ ...sourcedPaidSuccessEvent(end), actor: "" }), []],
    ["100000-character actor", (end) => ({ ...sourcedPaidSuccessEvent(end), actor: "n".repeat(100_000) }), ["n".repeat(100_000), "n".repeat(40)]],
    ["100000-character event id", (end) => ({ ...sourcedPaidSuccessEvent(end), id: "i".repeat(100_000) }), ["i".repeat(100_000), "i".repeat(40)]],
  ];
  for (const [label, mutate, leaked] of cases) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith((end) => mutate(end));
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    assert.equal(snapshot.byResult?.paid_success || 0, 0, `${label} counted paid success`);
    assert.equal(snapshot.paidSuccessActors || 0, 0, `${label} counted paid actor`);
    assert.equal(snapshot.externalActors || 0, 0, `${label} counted external actor`);
    assert.equal(snapshot.parseableCredentialAttemptActors || 0, 0, `${label} counted credential actor`);
    const serialized = JSON.stringify(snapshot);
    for (const value of leaked) {
      assert.equal(serialized.includes(value), false, `${label} leaked into public output`);
    }
    assert.ok(serialized.length < PUBLIC_SNAPSHOT_MAX_CHARS, `${label} inflated public snapshot to ${serialized.length}`);
    await rm(dataDir, { recursive: true, force: true });
  }
});

const SATURATED_QUERY_KEYS = Object.freeze(
  Array.from({ length: 20 }, (_, index) => `key${String(index).padStart(2, "0")}`),
);

const CROSS_FIELD_MISMATCHES = [
  ["paymentPresent=false with paymentIdentifier", (end) => ({
    ...discoveryEvent(end),
    paymentIdentifier: "cdcdcdcdcdcdcdcdcdcdcdcd",
  })],
  ["POST constructed request", (end) => ({
    ...constructedCrawlerEvent(end),
    method: "POST",
  })],
  ["constructed POST extract-batch with zero required keys", (end) => ({
    ...constructedCrawlerEvent(end),
    method: "POST",
    route: "/extract/batch",
    queryKeys: [],
    requestConstruction: "constructed",
    requestConstructionRequiredKeyCount: 0,
  })],
  ["parsed credential without paymentActor", (end) => ({
    ...sourcedPaidSuccessEvent(end),
    paymentActor: null,
    paymentIdentifier: null,
  })],
  ["unparsed credential with paymentActor", (end) => ({
    ...sourcedPaidSuccessEvent(end),
    paymentCredentialParsed: false,
    paymentIdentifier: null,
  })],
  ["paymentPresent=false with paymentProtocol", (end) => ({
    ...discoveryEvent(end),
    paymentProtocol: "x402",
  })],
  ["paymentPresent=false with parsed credential", (end) => ({
    ...discoveryEvent(end),
    paymentCredentialParsed: true,
    paymentActor: "abababababababababababab",
  })],
  ["paymentIdentifier on parsed mpp credential", (end) => ({
    ...sourcedPaidSuccessEvent(end),
    paymentProtocol: "mpp",
  })],
  ["paymentIdentifier without parsed credential", (end) => ({
    ...sourcedPaidSuccessEvent(end),
    paymentCredentialParsed: false,
    paymentActor: null,
  })],
  ["constructed with zero required keys", (end) => ({
    ...constructedCrawlerEvent(end),
    requestConstructionRequiredKeyCount: 0,
  })],
  ["constructed without the declared required query key", (end) => ({
    ...constructedCrawlerEvent(end),
    queryKeys: [],
  })],
  ["constructed above writer required-key limit", (end) => ({
    ...constructedCrawlerEvent(end),
    requestConstructionRequiredKeyCount: 21,
  })],
  ["constructed on saturated undeclared route", (end) => privacySafeEvent({
    ts: end,
    route: "/mcp",
    kind: "paid",
    matched: true,
    queryKeys: SATURATED_QUERY_KEYS,
    requestConstruction: "constructed",
    requestConstructionRequiredKeyCount: 0,
    status: 402,
    result: "challenge",
  })],
  ["constructed on saturated not-measured route", (end) => privacySafeEvent({
    ts: end,
    route: "/deep-audit",
    kind: "paid",
    matched: true,
    queryKeys: SATURATED_QUERY_KEYS,
    requestConstruction: "constructed",
    requestConstructionRequiredKeyCount: 0,
    status: 402,
    result: "challenge",
  })],
  ["undeclared with positive required keys", (end) => ({
    ...constructedCrawlerEvent(end),
    requestConstruction: "undeclared",
    requestConstructionRequiredKeyCount: 1,
  })],
  ["not_measured with positive required keys", (end) => ({
    ...discoveryEvent(end),
    requestConstructionRequiredKeyCount: 1,
  })],
  ["constructed on a discovery route", (end) => ({
    ...discoveryEvent(end),
    requestConstruction: "constructed",
    requestConstructionRequiredKeyCount: 1,
  })],
  ["missing_required_input on POST", (end) => ({
    ...constructedCrawlerEvent(end),
    method: "POST",
    requestConstruction: "missing_required_input",
    requestConstructionRequiredKeyCount: 1,
    status: 402,
    result: "challenge",
  })],
  ["constructed unmatched route", (end) => ({
    ...mcpProbeEvent(end),
    requestConstruction: "constructed",
    requestConstructionRequiredKeyCount: 1,
  })],
  ["crawler without a classified discovery source", (end) => ({
    ...constructedCrawlerEvent(end),
    agentDiscoverySource: null,
  })],
  ["paying crawler instead of writer-classified external origin", (end) => ({
    ...sourcedPaidSuccessEvent(end),
    originClass: "crawler",
    agentDiscoverySource: "agent402",
  })],
  ["unpaid sourced external instead of writer-classified crawler origin", (end) => ({
    ...constructedCrawlerEvent(end),
    originClass: "external",
  })],
  ["settlement amount without settlement reference", (end) => ({
    ...discoveryEvent(end),
    settlementAmountAtomic: "1",
  })],
  ["settlement network without settlement reference", (end) => ({
    ...discoveryEvent(end),
    settlementNetwork: "eip155:8453",
  })],
  ["settlement currency without settlement reference", (end) => ({
    ...discoveryEvent(end),
    settlementCurrency: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  })],
  ["status below writer response range", (end) => ({
    ...discoveryEvent(end),
    status: 99,
  })],
  ["status above writer response range", (end) => ({
    ...discoveryEvent(end),
    status: 1000,
  })],
];

test("writer-impossible cross-field v3 rows cannot establish coverage or change public counts", async () => {
  for (const [label, mutate] of CROSS_FIELD_MISMATCHES) {
    const { snapshot, dataDir } = await snapshotCompleteWindowWith(mutate);
    assertCannotUndercountWhileClaimingComplete(snapshot, label);
    assert.equal(snapshot.constructedRequestEvents, 0, `${label} counted constructed request`);
    assert.equal(snapshot.paymentIdentifierEvents || 0, 0, `${label} counted payment identifier`);
    assert.equal(snapshot.parseableCredentialAttemptEvents || 0, 0, `${label} counted parsed credential`);
    assert.equal(snapshot.byResult?.paid_success || 0, 0, `${label} counted paid success`);
    assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
    const serialized = JSON.stringify(snapshot);
    assert.ok(serialized.length < PUBLIC_SNAPSHOT_MAX_CHARS, `${label} inflated public snapshot to ${serialized.length}`);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("middleware stores oversized settlement amounts as null without poisoning integrity", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-settlement-bound-"));
  const now = Date.now();
  const start = new Date(now - 26 * 60 * 60 * 1000).toISOString();
  await seedEventFiles(dataDir, { current: [discoveryEvent(start)] });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "test-secret",
    requestConstructionSince: start,
    agentDiscoverySince: start,
    credentialAttemptSince: start,
    settlementEvidenceSince: start,
  });

  const paymentSignature = Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "20000",
      asset: "0x2222222222222222222222222222222222222222",
      payTo: "0x3333333333333333333333333333333333333333",
    },
    payload: { authorization: { from: "0x1111111111111111111111111111111111111111" } },
    extensions: { "payment-identifier": { info: { id: "order_1234567890abcdef" } } },
  })).toString("base64");
  const settlementReference = `0x${"4".repeat(64)}`;
  const oversizedAmount = `1${"0".repeat(78)}`;
  const maxLengthAmount = "9".repeat(78);

  function emitPaidSuccess(amount) {
    const listeners = new Map();
    const paymentResponse = Buffer.from(JSON.stringify({
      success: true,
      transaction: settlementReference,
      amount,
      network: "eip155:8453",
      asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    })).toString("base64");
    telemetry.middleware({
      path: "/extract",
      url: "/extract",
      method: "GET",
      headers: {
        "user-agent": "Agent402/1.0",
        "payment-signature": paymentSignature,
      },
      query: { url: "https://example.com/resource" },
      ip: "203.0.113.79",
      socket: {},
    }, {
      statusCode: 200,
      once(name, listener) { listeners.set(name, listener); },
      getHeader(name) {
        return String(name).toLowerCase() === "payment-response" ? paymentResponse : undefined;
      },
    }, () => {});
    listeners.get("finish")?.();
  }

  emitPaidSuccess(oversizedAmount);
  await telemetry.flush();
  const oversizedRaw = await readFile(telemetry.paths.currentPath, "utf8");
  const oversizedWritten = oversizedRaw.trim().split("\n").map((line) => JSON.parse(line)).at(-1);
  assert.equal(oversizedWritten.settlementAmountAtomic, null);
  assert.equal(oversizedWritten.settlementReference, settlementReference);
  assert.equal(oversizedRaw.includes(oversizedAmount), false);
  const oversizedSnapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(oversizedSnapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(oversizedSnapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(oversizedSnapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(oversizedSnapshot.requestedWindowComplete, true);
  assert.equal(oversizedSnapshot.requestConstructionCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(oversizedSnapshot.byResult.paid_success, 1);
  assert.equal(oversizedSnapshot.settlementReferencePaidSuccesses, 1);
  assert.equal(JSON.stringify(oversizedSnapshot).includes(oversizedAmount), false);

  emitPaidSuccess(maxLengthAmount);
  emitPaidSuccess("20000");
  await telemetry.flush();
  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  const written = raw.trim().split("\n").map((line) => JSON.parse(line));
  const liveRows = written.filter((row) => row.settlementReference === settlementReference);
  assert.equal(liveRows.some((row) => row.settlementAmountAtomic === null), true);
  assert.equal(liveRows.some((row) => row.settlementAmountAtomic === maxLengthAmount), true);
  assert.equal(liveRows.some((row) => row.settlementAmountAtomic === "20000"), true);
  assert.equal(raw.includes(oversizedAmount), false);

  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(snapshot.requestedWindowComplete, true);
  assert.equal(snapshot.byResult.paid_success, 3);
  assert.equal(snapshot.settlementReferencePaidSuccesses, 3);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(oversizedAmount), false);
  assert.ok(serialized.length < PUBLIC_SNAPSHOT_MAX_CHARS);
  await rm(dataDir, { recursive: true, force: true });
});

test("canonical v4 MCP typed rows are consumed separately and corrupt v4 is unusable", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-v4-"));
  const telemetry = createCommerceTelemetry({ dataDir, secret: "typed-v4-secret" });
  const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const decision = evaluateMcpTypedTelemetryOutcome({
    schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
    binding: {
      tool: "enrich",
      productSku: "samedaydesk-enrich",
      resource: "mcp://tool/enrich",
      issuedOfferDigest: digest,
    },
    request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
    response: { hasId: true, id: 7, kind: "tool_result" },
    credential: { state: "verified", offerDigest: digest },
    execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
    settlement: { state: "succeeded", offerDigest: digest },
  });
  telemetry.appendMcpTypedDecision(decision);
  await telemetry.flush();
  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  assert.equal(raw.includes("mcp-typed-telemetry.ndjson"), false);
  const row = JSON.parse(raw.trim());
  assert.equal(row.v, 4);
  assert.equal(row.sourceContract, "mcp_typed_outcome");
  assert.equal(isCanonicalMcpTypedCommerceEvent(row), true);
  const typedSnapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(typedSnapshot.mcpTyped.parseableRecordCount, 1);
  assert.equal(typedSnapshot.mcpTyped.byResult.paid_success, 1);
  assert.equal(typedSnapshot.mcpTyped.byTool.enrich, 1);
  assert.equal(typedSnapshot.retainedParseableEventCount, 0);
  assert.equal(typedSnapshot.byResult.paid_success || 0, 0);
  assert.equal(typedSnapshot.coverage.integrity.currentFile.unusableRecordCount, 0);

  await writeFile(telemetry.paths.currentPath, `${raw.trim()}\n{"v":4,"sourceContract":"mcp_typed_outcome"}\n`);
  const broken = await telemetry.snapshot({ days: 90 });
  assert.equal(broken.coverage.integrity.currentFile.unusableRecordCount, 1);
  assert.equal(broken.mcpTyped.parseableRecordCount, 1);
  await rm(dataDir, { recursive: true, force: true });
});

function typedChallengeDecision({ credentialState }) {
  const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  return evaluateMcpTypedTelemetryOutcome({
    schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
    binding: {
      tool: "enrich",
      productSku: "samedaydesk-enrich",
      resource: "mcp://tool/enrich",
      issuedOfferDigest: digest,
    },
    request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
    response: { hasId: true, id: 7, kind: "payment_required" },
    credential: { state: credentialState, offerDigest: null },
    execution: { state: "not_invoked", handlerInvoked: false, resultIsError: null },
    settlement: { state: "not_attempted", offerDigest: null },
  });
}

test("canonical v4 ledger persists absent and rejected challenges without redefining presence", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-challenges-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "typed-challenge-secret",
    writerProcessCount: 1,
  });
  const absent = typedChallengeDecision({ credentialState: "absent" });
  const rejected = typedChallengeDecision({ credentialState: "rejected" });
  assert.equal(absent.result, "challenge");
  assert.equal(absent.paymentPresent, false);
  assert.equal(rejected.result, "challenge");
  assert.equal(rejected.paymentPresent, true);
  const queued = telemetry.appendMcpTypedDecision(absent);
  assert.equal(typeof queued?.then, "function");
  await queued;
  await telemetry.appendMcpTypedDecision(rejected);
  await telemetry.flush();
  const rows = (await readFile(telemetry.paths.currentPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].paymentPresent, false);
  assert.equal(rows[0].paymentCredentialParsed, false);
  assert.equal(rows[1].paymentPresent, true);
  assert.equal(rows[1].paymentCredentialParsed, false);
  assert.equal(isCanonicalMcpTypedCommerceEvent(rows[0]), true);
  assert.equal(isCanonicalMcpTypedCommerceEvent(rows[1]), true);
  const snapshot = await telemetry.snapshot({ days: 30 });
  assert.equal(snapshot.mcpTyped.byResult.challenge, 2);
  await rm(dataDir, { recursive: true, force: true });
});

test("authenticated MCP validation markers bind a privacy-safe exact digest to one typed row", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-attribution-"));
  const internalToken = "internal-token-for-attribution-review-0001";
  const marker = "release-canary-amendment7-20260822";
  try {
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-attribution-secret",
      internalToken,
      writerProcessCount: 1,
    });
    const requestAttribution = telemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": internalToken,
        "x-samedaydesk-validation-marker": marker,
      },
    });
    assert.ok(requestAttribution);
    assert.equal(requestAttribution.classification, "validation");
    assert.equal(requestAttribution.evidence, "internal_token");
    assert.equal(requestAttribution.schemaVersion, "samedaydesk.mcp-request-attribution.v1");
    assert.match(requestAttribution.proof, /^[0-9a-f]{64}$/);
    const expectedDigest = createHash("sha256")
      .update("samedaydesk.mcp-request-attribution-marker.v1\0")
      .update(marker)
      .digest("hex");
    assert.equal(digestMcpTypedAttributionMarker(marker), expectedDigest);
    assert.equal(requestAttribution.markerDigest, expectedDigest);

    await telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
      requestAttribution,
    );
    await telemetry.flush();
    const raw = await readFile(telemetry.paths.currentPath, "utf8");
    const row = JSON.parse(raw.trim());
    assert.equal(isCanonicalMcpTypedCommerceEvent(row), true);
    assert.deepEqual(row.requestAttribution, {
      schemaVersion: "samedaydesk.mcp-request-attribution.v1",
      classification: "validation",
      evidence: "internal_token",
      markerDigest: expectedDigest,
    });
    assert.equal(Object.hasOwn(row.requestAttribution, "proof"), false);
    assert.equal(raw.includes(marker), false);
    assert.equal(raw.includes(internalToken), false);
    assert.equal(row.accounting, false);
    assert.equal(row.revenue, false);
    assert.equal(row.demand, false);
    assert.equal(row.independentUse, false);
    assert.equal(row.chainTruth, false);
    assert.equal(row.payerIdentity, false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("forged, mismatched, missing, malformed, and hostile MCP markers fail to legacy-compatible rows", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-attribution-hostile-"));
  const internalToken = "internal-token-for-attribution-review-0002";
  const marker = "release-canary-amendment7-hostile";
  try {
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-attribution-hostile-secret",
      internalToken,
      writerProcessCount: 1,
    });
    const attested = telemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": internalToken,
        "x-samedaydesk-validation-marker": marker,
      },
    });
    assert.ok(attested);
    assert.equal(telemetry.mcpTypedAttributionForRequest({
      headers: { "x-samedaydesk-internal": internalToken },
    }), null);
    assert.equal(telemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": "wrong-internal-token-for-review-0000",
        "x-samedaydesk-validation-marker": marker,
      },
    }), null);
    assert.equal(telemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": internalToken,
        "x-samedaydesk-validation-marker": "too-short",
      },
    }), null);

    const forged = {
      schemaVersion: "samedaydesk.mcp-request-attribution.v1",
      classification: "validation",
      evidence: "internal_token",
      markerDigest: "b".repeat(64),
      proof: "c".repeat(64),
    };
    const mismatched = { ...attested, markerDigest: "d".repeat(64) };
    const hostile = new Proxy({}, {
      ownKeys() { throw new Error("PRIVATE_ATTRIBUTION_MARKER_MUST_NOT_ESCAPE"); },
    });
    const cases = [null, forged, mismatched, hostile];
    for (const attribution of cases) {
      await telemetry.appendMcpTypedDecision(
        typedChallengeDecision({ credentialState: "absent" }),
        attribution,
      );
    }
    await telemetry.flush();
    const raw = await readFile(telemetry.paths.currentPath, "utf8");
    const rows = raw.trim().split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(rows.length, cases.length);
    for (const row of rows) {
      assert.equal(isCanonicalMcpTypedCommerceEvent(row), true);
      assert.equal(Object.hasOwn(row, "requestAttribution"), false);
      assert.equal(row.result, "challenge");
    }
    assert.equal(raw.includes("PRIVATE_ATTRIBUTION_MARKER_MUST_NOT_ESCAPE"), false);

    const legacy = adaptMcpTypedDecisionToCommerceEvent(
      typedChallengeDecision({ credentialState: "absent" }),
    );
    assert.equal(isCanonicalMcpTypedCommerceEvent(legacy), true);
    assert.equal(Object.hasOwn(legacy, "requestAttribution"), false);

    const shortTokenTelemetry = createCommerceTelemetry({
      dataDir: path.join(dataDir, "short-token"),
      secret: "typed-attribution-short-token-secret",
      internalToken: "short",
      writerProcessCount: 1,
    });
    assert.equal(shortTokenTelemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": "short",
        "x-samedaydesk-validation-marker": marker,
      },
    }), null);
    const nonStringTokenTelemetry = createCommerceTelemetry({
      dataDir: path.join(dataDir, "non-string-token"),
      secret: "typed-attribution-non-string-token-secret",
      internalToken: { toString: () => { throw new Error("CONFIG_MUST_NOT_ESCAPE"); } },
      writerProcessCount: 1,
    });
    assert.equal(nonStringTokenTelemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": internalToken,
        "x-samedaydesk-validation-marker": marker,
      },
    }), null);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("appendMcpTypedDecision owns the canonical event at call time", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-call-time-"));
  try {
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-call-time-secret",
      writerProcessCount: 1,
    });
    const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const decision = evaluateMcpTypedTelemetryOutcome({
      schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
      binding: {
        tool: "enrich",
        productSku: "samedaydesk-enrich",
        resource: "mcp://tool/enrich",
        issuedOfferDigest: digest,
      },
      request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
      response: { hasId: true, id: 7, kind: "tool_result" },
      credential: { state: "verified", offerDigest: digest },
      execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
      settlement: { state: "succeeded", offerDigest: digest },
    });
    assert.equal(decision.result, "paid_success");
    assert.equal(decision.action, "emit");
    const pending = telemetry.appendMcpTypedDecision(decision);
    decision.action = "drop";
    decision.result = "invalid";
    decision.reason = "mutated_reason";
    decision.paymentPresent = false;
    decision.paymentCredentialParsed = false;
    decision.handlerInvoked = false;
    decision.applicationOutcome = "not_run";
    decision.settlementState = "not_attempted";
    decision.schemaVersion = "mutated.schema";
    decision.binding.tool = "read";
    decision.binding.productSku = "samedaydesk-read";
    decision.binding.resource = "mcp://tool/read";
    decision.binding.issuedOfferDigest = "b".repeat(64);
    await pending;
    await telemetry.flush();
    let rows = (await readFile(telemetry.paths.currentPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(isCanonicalMcpTypedCommerceEvent(rows[0]), true);
    assert.equal(rows[0].action, "emit");
    assert.equal(rows[0].result, "paid_success");
    assert.equal(rows[0].reason, "typed_paid_success");
    assert.equal(rows[0].paymentPresent, true);
    assert.equal(rows[0].paymentCredentialParsed, true);
    assert.equal(rows[0].handlerInvoked, true);
    assert.equal(rows[0].applicationOutcome, "success");
    assert.equal(rows[0].settlementState, "succeeded");
    assert.equal(rows[0].binding.tool, "enrich");
    assert.equal(rows[0].binding.productSku, "samedaydesk-enrich");
    assert.equal(rows[0].binding.resource, "mcp://tool/enrich");
    assert.equal(rows[0].binding.issuedOfferDigest, digest);

    const replacedGraph = typedChallengeDecision({ credentialState: "absent" });
    await telemetry.appendMcpTypedDecision(replacedGraph);
    replacedGraph.binding = {
      tool: "read",
      productSku: "samedaydesk-read",
      resource: "mcp://tool/read",
      issuedOfferDigest: "c".repeat(64),
    };
    replacedGraph.result = "paid_success";
    await telemetry.flush();

    const invalidAtCallTime = { v: 4, sourceContract: "mcp_typed_outcome", action: "emit" };
    const queuedInvalid = telemetry.appendMcpTypedDecision(invalidAtCallTime);
    Object.assign(invalidAtCallTime, {
      result: "challenge",
      reason: "typed_payment_required",
      paymentPresent: false,
      paymentCredentialParsed: false,
      handlerInvoked: false,
      applicationOutcome: "not_run",
      settlementState: "not_attempted",
      binding: null,
    });
    await queuedInvalid;
    await telemetry.flush();
    rows = (await readFile(telemetry.paths.currentPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].result, "challenge");
    assert.equal(rows[1].reason, "typed_payment_required");
    assert.equal(rows[1].binding.tool, "enrich");
    assert.equal(rows[1].binding.issuedOfferDigest, digest);
    assert.equal(isCanonicalMcpTypedCommerceEvent(rows[1]), true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("appendMcpTypedDecision contains hostile adaptation failures without surfacing their text", async () => {
  const PRIVATE_MARKER = "PRIVATE_REVIEW_MARKER_6a61d8";
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-hostile-"));
  const logged = [];
  const originalError = console.error;
  console.error = (message) => { logged.push(String(message)); };
  try {
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-hostile-secret",
      writerProcessCount: 1,
    });
    const hostileInputs = [
      ["root proxy with throwing get trap", () => new Proxy({}, {
        get() { throw new Error(PRIVATE_MARKER); },
      })],
      ["throwing binding accessor", () => Object.defineProperty({
        action: "emit",
        result: "challenge",
      }, "binding", {
        enumerable: true,
        get() { throw new Error(PRIVATE_MARKER); },
      })],
      ["revoked proxy", () => {
        const pair = Proxy.revocable({}, {});
        pair.revoke();
        return pair.proxy;
      }],
    ];
    for (const [, makeInput] of hostileInputs) {
      let escaped = null;
      let pending = null;
      try {
        pending = telemetry.appendMcpTypedDecision(makeInput());
      } catch (error) {
        escaped = error;
      }
      assert.equal(escaped, null);
      assert.equal(typeof pending?.then, "function");
      await assert.doesNotReject(pending);
    }

    const queuedAfterHostile = telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
    );
    assert.equal(typeof queuedAfterHostile?.then, "function");
    await queuedAfterHostile;
    await telemetry.flush();

    const raw = await readFile(telemetry.paths.currentPath, "utf8").catch(() => "");
    const rows = raw.trim() ? raw.trim().split("\n").filter(Boolean).map(JSON.parse) : [];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].result, "challenge");
    assert.equal(rows[0].binding.tool, "enrich");
    assert.equal(isCanonicalMcpTypedCommerceEvent(rows[0]), true);
    assert.ok(!raw.includes(PRIVATE_MARKER));
    assert.ok(logged.every((line) => !line.includes(PRIVATE_MARKER)));
  } finally {
    console.error = originalError;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("appendMcpTypedDecision still stores nonthrowing accessor and plain object decisions", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-accessor-"));
  try {
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-accessor-secret",
      writerProcessCount: 1,
    });

    const accessorDecision = typedChallengeDecision({ credentialState: "absent" });
    const accessorBinding = accessorDecision.binding;
    Object.defineProperty(accessorDecision, "binding", {
      enumerable: true,
      get() { return accessorBinding; },
    });
    const accessorPending = telemetry.appendMcpTypedDecision(accessorDecision);
    assert.equal(typeof accessorPending?.then, "function");
    await accessorPending;

    const plainDecision = typedChallengeDecision({ credentialState: "rejected" });
    const plainPending = telemetry.appendMcpTypedDecision(plainDecision);
    assert.equal(typeof plainPending?.then, "function");
    await plainPending;

    await telemetry.flush();
    const rows = (await readFile(telemetry.paths.currentPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].result, "challenge");
    assert.equal(rows[0].paymentPresent, false);
    assert.equal(rows[0].binding.tool, "enrich");
    assert.equal(rows[0].binding.issuedOfferDigest, "a".repeat(64));
    assert.equal(rows[1].result, "challenge");
    assert.equal(rows[1].paymentPresent, true);
    assert.equal(rows[1].binding.tool, "enrich");
    assert.equal(isCanonicalMcpTypedCommerceEvent(rows[0]), true);
    assert.equal(isCanonicalMcpTypedCommerceEvent(rows[1]), true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("typed snapshot coverage freshness and source-local integrity are retained", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-coverage-"));
  const now = Date.now();
  const oldTs = new Date(now - 31 * 86_400_000).toISOString();
  const recentTs = new Date(now - 1_000).toISOString();
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "typed-coverage-secret",
    writerProcessCount: 1,
    mcpTypedSince: new Date(now - 90 * 86_400_000).toISOString(),
    mcpTypedFreshnessMaxAgeMs: 900_000,
  });
  const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const decision = evaluateMcpTypedTelemetryOutcome({
    schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
    binding: {
      tool: "enrich",
      productSku: "samedaydesk-enrich",
      resource: "mcp://tool/enrich",
      issuedOfferDigest: digest,
    },
    request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
    response: { hasId: true, id: 7, kind: "tool_result" },
    credential: { state: "verified", offerDigest: digest },
    execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
    settlement: { state: "succeeded", offerDigest: digest },
  });
  const oldEvent = adaptMcpTypedDecisionToCommerceEvent(decision, {
    id: "11111111-1111-4111-8111-111111111111",
    ts: oldTs,
  });
  const recentEvent = adaptMcpTypedDecisionToCommerceEvent(decision, {
    id: "22222222-2222-4222-8222-222222222222",
    ts: recentTs,
  });
  await writeFile(
    telemetry.paths.currentPath,
    `${JSON.stringify(oldEvent)}\n${JSON.stringify(recentEvent)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  const snapshot = await telemetry.snapshot({ days: 30 });
  const coverage = snapshot.mcpTyped.coverage;
  assert.equal(coverage.requestedWindowComplete, true);
  assert.equal(coverage.requestedWindowCoverage, COMMERCE_COVERAGE_COMPLETE);
  assert.equal(coverage.retainedObservationStart, oldTs);
  assert.equal(coverage.retainedObservationEnd, recentTs);
  assert.equal(coverage.freshness.latestObservationAt, recentTs);
  assert.equal(coverage.freshness.status, "fresh");
  assert.equal(coverage.freshness.maxAgeMs, 900_000);
  assert.ok(Number.isFinite(coverage.freshness.ageMs) && coverage.freshness.ageMs >= 0);
  assert.equal(coverage.integrity.status, COMMERCE_INTEGRITY_OK);
  assert.equal(coverage.integrity.currentFile.parseableRecordCount, 2);
  assert.equal(coverage.integrity.currentFile.unusableRecordCount, 0);
  await appendFile(
    telemetry.paths.currentPath,
    `${JSON.stringify({ v: 4, sourceContract: "mcp_typed_outcome" })}\n`,
    "utf8",
  );
  const corrupt = await telemetry.snapshot({ days: 30 });
  assert.equal(corrupt.mcpTyped.coverage.integrity.status, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  assert.equal(corrupt.mcpTyped.coverage.integrity.currentFile.unusableRecordCount, 1);
  assert.ok(corrupt.coverage.integrity.currentFile.unusableRecordCount >= 1);
  await rm(dataDir, { recursive: true, force: true });
});

test("late baseline does not claim full requested window", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-late-baseline-"));
  try {
    const now = Date.now();
    const baseline = new Date(now - 86_400_000).toISOString();
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-late-baseline-secret",
      writerProcessCount: 1,
      mcpTypedSince: baseline,
    });
    const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const decision = evaluateMcpTypedTelemetryOutcome({
      schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
      binding: {
        tool: "enrich",
        productSku: "samedaydesk-enrich",
        resource: "mcp://tool/enrich",
        issuedOfferDigest: digest,
      },
      request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
      response: { hasId: true, id: 7, kind: "tool_result" },
      credential: { state: "verified", offerDigest: digest },
      execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
      settlement: { state: "succeeded", offerDigest: digest },
    });
    const event = adaptMcpTypedDecisionToCommerceEvent(decision, {
      id: "00000000-0000-4000-8000-000000000001",
      ts: baseline,
    });
    await writeFile(telemetry.paths.currentPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    const snapshot = await telemetry.snapshot({ days: 30 });
    assert.equal(snapshot.mcpTyped.coverage.requestedWindowComplete, false);
    assert.equal(snapshot.mcpTyped.coverage.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("future rows do not enter window or freshness", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-future-row-"));
  try {
    const now = Date.now();
    const future = new Date(now + 86_400_000).toISOString();
    const baseline = new Date(now - 60 * 86_400_000).toISOString();
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-future-row-secret",
      writerProcessCount: 1,
      mcpTypedSince: baseline,
    });
    const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const decision = evaluateMcpTypedTelemetryOutcome({
      schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
      binding: {
        tool: "enrich",
        productSku: "samedaydesk-enrich",
        resource: "mcp://tool/enrich",
        issuedOfferDigest: digest,
      },
      request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
      response: { hasId: true, id: 7, kind: "tool_result" },
      credential: { state: "verified", offerDigest: digest },
      execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
      settlement: { state: "succeeded", offerDigest: digest },
    });
    const event = adaptMcpTypedDecisionToCommerceEvent(decision, {
      id: "00000000-0000-4000-8000-000000000001",
      ts: future,
    });
    await writeFile(telemetry.paths.currentPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    const snapshot = await telemetry.snapshot({ days: 30 });
    assert.equal(snapshot.mcpTyped.parseableRecordCount, 0);
    assert.equal(snapshot.mcpTyped.byResult.paid_success || 0, 0);
    assert.equal(snapshot.mcpTyped.coverage.freshness.status, "no_observations");
    assert.equal(snapshot.mcpTyped.coverage.freshness.latestObservationAt, null);
    assert.equal(snapshot.mcpTyped.coverage.retainedObservationStart, null);
    assert.equal(snapshot.mcpTyped.coverage.retainedObservationEnd, null);
    assert.equal(snapshot.mcpTyped.coverage.requestedWindowComplete, false);
    assert.equal(snapshot.mcpTyped.coverage.integrity.status, COMMERCE_INTEGRITY_SOURCE_LOCAL_DRIFT);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("production shutdown helper rejects undrained or failed lifecycle visibly", async () => {
  assert.equal(typeof drainCommerceTelemetryForShutdown, "function");
  await assert.rejects(() => drainCommerceTelemetryForShutdown({
    typedTelemetryLifecycle: {
      async shutdown() { return { drained: false, pending: 1, failures: 0 }; },
    },
    commerceTelemetry: { async flush() {} },
    timeoutMs: 5,
  }));
  await assert.rejects(() => drainCommerceTelemetryForShutdown({
    typedTelemetryLifecycle: {
      async shutdown() { throw new Error("reviewer-lifecycle-error"); },
    },
    commerceTelemetry: { async flush() {} },
    timeoutMs: 5,
  }));
  const order = [];
  await drainCommerceTelemetryForShutdown({
    typedTelemetryLifecycle: {
      async shutdown() {
        order.push("typed");
        return { drained: true, pending: 0, failures: 0 };
      },
    },
    commerceTelemetry: { async flush() { order.push("writer"); } },
    timeoutMs: 5,
  });
  assert.deepEqual(order, ["typed", "writer"]);
  const writerOnly = [];
  await drainCommerceTelemetryForShutdown({
    typedTelemetryLifecycle: null,
    commerceTelemetry: { async flush() { writerOnly.push("writer"); } },
    timeoutMs: 5,
  });
  assert.deepEqual(writerOnly, ["writer"]);
  await assert.rejects(() => drainCommerceTelemetryForShutdown({
    typedTelemetryLifecycle: {
      async shutdown() { return { drained: true, pending: 0, failures: 0 }; },
    },
    commerceTelemetry: { async flush() { throw new Error("reviewer-writer-error"); } },
    timeoutMs: 5,
  }));
});

test("typed MCP declared source is untrusted metadata separate from owner-validation proof", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-typed-declared-source-"));
  const internalToken = "internal-token-for-declared-source-c30-0001";
  const marker = "release-canary-declared-source-c30-01";
  try {
    const telemetry = createCommerceTelemetry({
      dataDir,
      secret: "typed-declared-source-secret",
      internalToken,
      writerProcessCount: 1,
      mcpTypedSince: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": "agent-skills-v1" },
    }), "agent-skills");
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": "Agent-Skills-V1" },
    }), "agent-skills");
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": "agentictrade-v1" },
    }), "agentictrade");
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": "not-a-real-source" },
    }), null);
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": ["agent-skills-v1"] },
    }), null);
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": { value: "agent-skills-v1" } },
    }), null);
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: {},
    }), null);
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({
      headers: { "x-samedaydesk-agent-source": "agent-skills-v1,agent-skills-v1" },
    }), null);
    const hostileHeaders = {
      get "x-samedaydesk-agent-source"() { throw new Error("HEADER_MUST_NOT_ESCAPE"); },
    };
    assert.equal(telemetry.mcpTypedDeclaredSourceForRequest({ headers: hostileHeaders }), null);

    const withHeader = telemetry.mcpTypedAttributionForRequest({
      headers: {
        "x-samedaydesk-internal": internalToken,
        "x-samedaydesk-validation-marker": marker,
        "x-samedaydesk-agent-source": "agent-skills-v1",
      },
    });
    assert.equal(withHeader.classification, "validation");
    assert.equal(withHeader.evidence, "internal_token");
    assert.equal(Object.hasOwn(withHeader, "declaredAgentDiscoverySource"), false);

    await telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
      null,
      "agent-skills-v1",
    );
    await telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
      withHeader,
      "agent-skills",
    );
    await telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
      null,
      "arbitrary-source-do-not-store",
    );
    await telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
      null,
      ["agent-skills-v1"],
    );
    await telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
    );
    const mutated = "agent-skills-v1";
    const pending = telemetry.appendMcpTypedDecision(
      typedChallengeDecision({ credentialState: "absent" }),
      null,
      mutated,
    );
    await pending;
    await telemetry.flush();
    const raw = await readFile(telemetry.paths.currentPath, "utf8");
    const rows = raw.trim().split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(rows.length, 6);
    assert.equal(isCanonicalMcpTypedCommerceEvent(rows[0]), true);
    assert.equal(rows[0].declaredAgentDiscoverySource, "agent-skills");
    assert.equal(Object.hasOwn(rows[0], "requestAttribution"), false);
    assert.equal(rows[1].declaredAgentDiscoverySource, "agent-skills");
    assert.equal(rows[1].requestAttribution.evidence, "internal_token");
    assert.equal(Object.hasOwn(rows[1].requestAttribution, "proof"), false);
    assert.equal(Object.hasOwn(rows[2], "declaredAgentDiscoverySource"), false);
    assert.equal(Object.hasOwn(rows[3], "declaredAgentDiscoverySource"), false);
    assert.equal(Object.hasOwn(rows[4], "declaredAgentDiscoverySource"), false);
    assert.equal(rows[5].declaredAgentDiscoverySource, "agent-skills");
    assert.equal(raw.includes("agent-skills-v1"), false);
    assert.equal(raw.includes(marker), false);
    assert.equal(raw.includes(internalToken), false);
    assert.equal(rows.every((row) => row.demand === false && row.revenue === false && row.accounting === false), true);

    const snapshot = await telemetry.snapshot({ days: 30 });
    assert.equal(snapshot.mcpTyped.byDeclaredSource["agent-skills"], 3);
    assert.equal(snapshot.agentSourceFunnel?.["agent-skills"], undefined);
    assert.equal(JSON.stringify(snapshot).includes("agent-skills-v1"), false);

    const legacy = adaptMcpTypedDecisionToCommerceEvent(
      typedChallengeDecision({ credentialState: "absent" }),
    );
    assert.equal(isCanonicalMcpTypedCommerceEvent(legacy), true);
    assert.equal(Object.hasOwn(legacy, "declaredAgentDiscoverySource"), false);
    for (const invalid of [null, undefined, "", "agent-skills-v1", [], {}, 1]) {
      assert.equal(isCanonicalMcpTypedCommerceEvent({ ...legacy, declaredAgentDiscoverySource: invalid }), false);
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("writer process gate accepts only the safe integer 1", async () => {
  const badDir = await mkdtemp(path.join(os.tmpdir(), "commerce-bad-writer-"));
  const goodDir = await mkdtemp(path.join(os.tmpdir(), "commerce-good-writer-"));
  try {
    assert.throws(() => createCommerceTelemetry({
      dataDir: badDir,
      secret: "writer-gate-secret",
      writerProcessCount: 2,
    }));
    const telemetry = createCommerceTelemetry({
      dataDir: goodDir,
      secret: "writer-gate-secret",
      writerProcessCount: 1,
    });
    const status = await telemetry.storageStatus();
    assert.equal(status.writerGate.mode, "single_process_only");
    assert.equal(status.writerGate.configuredProcesses, 1);
    assert.equal(status.writerGate.crossProcessSafe, false);
  } finally {
    await rm(badDir, { recursive: true, force: true });
    await rm(goodDir, { recursive: true, force: true });
  }
});

function sdkPaymentRequiredHeader(error) {
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    error,
    resource: { url: "https://agents.samedaydesk.com/extract", method: "GET" },
    accepts: [],
  })).toString("base64url");
}

function parseableAttemptCredential(payer, marker) {
  return Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "5000",
      asset: "0x5555555555555555555555555555555555555555",
      payTo: "0x6666666666666666666666666666666666666666",
    },
    payload: { authorization: { from: payer }, marker },
  })).toString("base64");
}

test("mounted HTTP and MCP producers record failure evidence without private text", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-failure-evidence-"));
  const sentinelError = "SENTINEL-ERROR-9f3a-DO-NOT-STORE verification failed";
  const sentinelCredentialMarker = "SENTINEL-CRED-9f3a-DO-NOT-STORE";
  const sentinelPayer = "0x5e4719e1c0de00000000000000000000000009f3";
  const sentinelQuery = "SENTINEL-QUERY-9f3a-DO-NOT-STORE";
  const sentinelMalformed = "SENTINEL-MALFORMED-9f3a-DO-NOT-STORE";
  const sentinelIgnoredHeader = "SENTINEL-IGNORED-HEADER-9f3a signature mismatch";
  const credential = parseableAttemptCredential(sentinelPayer, sentinelCredentialMarker);
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "failure-evidence-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  const paid = (requestPath, query, statusCode, responseHeaders = {}) => {
    emitEvidenceTestResponse(telemetry, {
      requestPath,
      originalUrl: requestPath,
      query,
      headers: { "payment-signature": credential },
      statusCode,
      responseHeaders,
      ip: "203.0.113.50",
      responseChunks: [Buffer.from("bounded-output")],
    });
  };
  paid("/extract", { url: `https://example.com/${sentinelQuery}` }, 402, {
    "payment-required": sdkPaymentRequiredHeader(sentinelError),
  });
  paid("/read", { url: "https://example.com/read" }, 402, {
    "x402-error": sentinelIgnoredHeader,
  });
  paid("/scan", { repo: "example/repo" }, 402, {
    "payment-required": sdkPaymentRequiredHeader("no matching payment requirements"),
  });
  paid("/schemaforge", { site: "https://example.com" }, 402, {
    "payment-required": sdkPaymentRequiredHeader("expired"),
  });
  paid("/enrich", { url: "https://example.com/enrich" }, 402, {
    "payment-required": sdkPaymentRequiredHeader("already used nonce"),
  });
  paid("/wallet-enrich", { wallet: "0x1111111111111111111111111111111111111111" }, 402, {
    "payment-required": sdkPaymentRequiredHeader("authorization signature mismatch"),
  });
  paid("/deep-audit", { url: "https://example.com/audit" }, 402, {
    "payment-required": sdkPaymentRequiredHeader("insufficient funds"),
  });
  paid("/defi/morpho-position", { wallet: "0x2222222222222222222222222222222222222222" }, 402, {
    "payment-required": sdkPaymentRequiredHeader("upstream temporarily unavailable"),
  });
  paid("/commerce/payment-offer-preflight", { url: "https://example.com/offer" }, 503);
  paid("/commerce/seller-integrity-audit", { origin: "https://example.com", route: "/extract" }, 409);
  paid("/commerce/contract-qualified-search", { query: "extract", requiredPaths: "/url" }, 400);
  paid("/extract", {}, 402);
  paid("/read", { url: "https://example.com/paid" }, 200);
  emitEvidenceTestResponse(telemetry, {
    requestPath: "/distribution/agent-discoverability-audit",
    originalUrl: "/distribution/agent-discoverability-audit",
    query: { origin: "https://example.com", intent: "audit" },
    headers: { "payment-signature": sentinelMalformed },
    statusCode: 402,
    ip: "203.0.113.51",
    responseChunks: [Buffer.from("malformed")],
  });
  const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const challenge = typedChallengeDecision({ credentialState: "rejected" });
  const applicationFailure = evaluateMcpTypedTelemetryOutcome({
    schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
    binding: {
      tool: "enrich",
      productSku: "samedaydesk-enrich",
      resource: "mcp://tool/enrich",
      issuedOfferDigest: digest,
    },
    request: { jsonrpc: "2.0", hasId: true, id: 12, method: "tools/call" },
    response: { hasId: true, id: 12, kind: "tool_result" },
    credential: { state: "verified", offerDigest: digest },
    execution: { state: "handler_error", handlerInvoked: true, resultIsError: true },
    settlement: { state: "not_attempted", offerDigest: null },
  });
  assert.equal(challenge.result, "challenge");
  assert.equal(applicationFailure.result, "application_failure");
  telemetry.appendMcpTypedDecision(challenge, null, null);
  telemetry.appendMcpTypedDecision(applicationFailure, null, null);
  await telemetry.flush();

  const journal = await readFile(telemetry.paths.currentPath, "utf8");
  const rareJournal = await readFile(telemetry.paths.rareFunnelPath, "utf8");
  const events = journal.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const httpEvents = events.filter((event) => event.v === 3);
  const byRouteStatus = (route, status, queryKey) => httpEvents.find((event) => (
    event.route === route
    && event.status === status
    && (queryKey === undefined || event.queryKeys.includes(queryKey))
  ));
  const verifier = byRouteStatus("/extract", 402, "url");
  const generic = byRouteStatus("/read", 402, "url");
  const terms = byRouteStatus("/scan", 402, "repo");
  const expired = byRouteStatus("/schemaforge", 402, "site");
  const replay = byRouteStatus("/enrich", 402, "url");
  const signature = byRouteStatus("/wallet-enrich", 402, "wallet");
  const funds = byRouteStatus("/deep-audit", 402, "url");
  const transient = byRouteStatus("/defi/morpho-position", 402, "wallet");
  const unavailable = byRouteStatus("/commerce/payment-offer-preflight", 503, "url");
  const conflict = byRouteStatus("/commerce/seller-integrity-audit", 409, "origin");
  const malformedBody = byRouteStatus("/commerce/contract-qualified-search", 400, "query");
  const missingInput = httpEvents.find((event) => event.route === "/extract" && event.status === 402 && event.queryKeys.length === 0);
  const paidSuccess = httpEvents.find((event) => event.route === "/read" && event.status === 200);
  const malformed = byRouteStatus("/distribution/agent-discoverability-audit", 402, "origin");
  assert.equal(verifier.paymentFailureCode, "payment_verification_failed");
  assert.equal(verifier.paymentFailureEvidence, "verifier_text");
  assert.equal(verifier.result, "challenge");
  assert.equal(generic.paymentFailureCode, "payment_verification_failed");
  assert.equal(generic.paymentFailureEvidence, "generic_402");
  assert.equal(terms.paymentFailureCode, "payment_terms_mismatch");
  assert.equal(terms.paymentFailureEvidence, "verifier_text");
  assert.equal(expired.paymentFailureCode, "payment_expired");
  assert.equal(expired.paymentFailureEvidence, "verifier_text");
  assert.equal(replay.paymentFailureCode, "payment_replay_rejected");
  assert.equal(replay.paymentFailureEvidence, "verifier_text");
  assert.equal(signature.paymentFailureCode, "signature_invalid");
  assert.equal(signature.paymentFailureEvidence, "verifier_text");
  assert.equal(funds.paymentFailureCode, "insufficient_funds");
  assert.equal(funds.paymentFailureEvidence, "verifier_text");
  assert.equal(transient.paymentFailureCode, "payment_service_unavailable");
  assert.equal(transient.paymentFailureEvidence, "verifier_text");
  assert.equal(unavailable.paymentFailureCode, "payment_service_unavailable");
  assert.equal(unavailable.paymentFailureEvidence, "http_status");
  assert.equal(conflict.paymentFailureCode, "request_binding_conflict");
  assert.equal(conflict.paymentFailureEvidence, "http_status");
  assert.equal(malformedBody.paymentFailureCode, "application_validation_failed");
  assert.equal(malformedBody.paymentFailureEvidence, "http_status");
  assert.equal(missingInput.paymentFailureCode, "missing_required_input");
  assert.equal(missingInput.paymentFailureEvidence, "request_shape");
  assert.equal(paidSuccess.result, "paid_success");
  assert.equal(paidSuccess.paymentFailureCode, null);
  assert.equal(paidSuccess.paymentFailureEvidence, null);
  assert.equal(malformed.paymentCredentialParsed, false);
  assert.equal(malformed.paymentFailureEvidence, "generic_402");
  const rareRows = await readRareFunnelRows(telemetry);
  const rareByCode = Object.fromEntries(rareRows.filter((row) => row.captureProvenance === "http_middleware").map((row) => [
    `${row.route}:${row.status}:${row.paymentFailureCode}`,
    row.paymentFailureEvidence,
  ]));
  assert.equal(rareByCode["/extract:402:payment_verification_failed"], "verifier_text");
  assert.equal(rareByCode["/read:402:payment_verification_failed"], "generic_402");
  const mcpRare = rareRows.filter((row) => row.captureProvenance === "mcp_typed_adapter");
  assert.equal(mcpRare.length, 2);
  assert.equal(mcpRare.every((row) => row.paymentFailureEvidence === "http_status"), true);
  assert.ok(mcpRare.some((row) => row.paymentFailureCode === "unknown_failure" && row.result === "challenge"));
  assert.ok(mcpRare.some((row) => row.paymentFailureCode === "application_validation_failed" && row.result === "service_failure"));

  const restarted = createCommerceTelemetry({
    dataDir,
    secret: "failure-evidence-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  const snapshot = await restarted.snapshot({ days: 1 });
  assert.equal(snapshot.byResult.paid_success, 1);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.verifier_text >= 1, true);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.generic_402 >= 1, true);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.request_shape, 1);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.http_status >= 1, true);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.not_retained, undefined);
  assert.equal(snapshot.credentialAttemptPolicy.includes("generic_402"), true);
  assert.equal(snapshot.credentialAttemptPolicy.includes("not_retained"), true);
  const published = `${JSON.stringify(snapshot)}\n${journal}\n${rareJournal}`;
  for (const secret of [sentinelError, sentinelCredentialMarker, sentinelPayer, sentinelQuery, sentinelMalformed, sentinelIgnoredHeader, credential]) {
    assert.equal(published.includes(secret), false, `retained private value ${secret.slice(0, 24)}`);
  }
  await rm(dataDir, { recursive: true, force: true });
});

test("historical failure rows stay not_retained and inconsistent evidence is unusable", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-failure-evidence-history-"));
  const end = new Date(Date.now() - 1000).toISOString();
  const historical = {
    ...challengeWithFailureCode(end, "payment_verification_failed", "aaaaaaaaaaaaaaaaaaaaaaab"),
    id: "00000000-0000-4000-8000-0000000000a1",
  };
  const classified = {
    ...challengeWithFailureCode(end, "payment_verification_failed", "aaaaaaaaaaaaaaaaaaaaaaac"),
    id: "00000000-0000-4000-8000-0000000000a2",
    paymentFailureEvidence: "generic_402",
  };
  const poisoned = {
    ...challengeWithFailureCode(end, "signature_invalid", "aaaaaaaaaaaaaaaaaaaaaaad"),
    id: "00000000-0000-4000-8000-0000000000a3",
    paymentFailureEvidence: "generic_402",
    facilitatorVerifiedValidPayment: true,
    claim: "facilitator_rejected_valid_payment",
  };
  const storedNotRetained = {
    ...challengeWithFailureCode(end, "payment_verification_failed", "aaaaaaaaaaaaaaaaaaaaaaae"),
    id: "00000000-0000-4000-8000-0000000000a4",
    paymentFailureEvidence: "not_retained",
  };
  await seedEventFiles(dataDir, { current: [historical, classified, poisoned, storedNotRetained] });
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "failure-evidence-history-secret",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
  });
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 2);
  assert.equal(snapshot.credentialAttemptByFailureCode.payment_verification_failed, 2);
  assert.equal(snapshot.credentialAttemptByFailureCode.signature_invalid, undefined);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.not_retained, 1);
  assert.equal(snapshot.credentialAttemptByFailureEvidence.generic_402, 1);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("facilitatorVerifiedValidPayment"), false);
  assert.equal(serialized.includes("facilitator_rejected_valid_payment"), false);
  await rm(dataDir, { recursive: true, force: true });
});

test("writer query keys use the shared presence predicate and round-trip through snapshot", async () => {
  declareDiscoveryContract({
    routeKey: "GET /work/opportunity-preflight",
    input: { alpha: "present", beta: "present" },
    inputSchema: {
      type: "object",
      properties: {
        alpha: { type: "string" },
        beta: { type: "string" },
      },
      required: ["alpha", "beta"],
    },
    output: { example: { ok: true } },
    outputSchema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    },
  });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-presence-round-trip-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "presence-round-trip-secret",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
  });
  const sentinel = "https://private.example/presence-do-not-store";
  function finish({ requestPath, method = "GET", query = {}, status = 402, headers = {}, body }) {
    const listeners = new Map();
    telemetry.middleware({
      path: requestPath,
      url: requestPath,
      method,
      headers,
      query,
      body,
      ip: "203.0.113.60",
      socket: {},
    }, {
      statusCode: status,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    }, () => {});
    const listener = listeners.get("finish");
    assert.ok(listener, `finish listener for ${method} ${requestPath}`);
    listener();
  }

  const absentFillers = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`k${String(index).padStart(2, "0")}`, ""]),
  );
  const cases = [
    {
      requestPath: "/openapi.json",
      status: 200,
      headers: { "user-agent": "Agent402/1.0" },
      query: { empty: "   ", kept: "label" },
      expect: { requestConstruction: "not_measured", requiredKeyCount: 0, queryKeys: ["kept"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      headers: { "user-agent": "Agent402/1.0" },
      query: { url: sentinel },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      headers: { "user-agent": "curl/8.0" },
      query: {},
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: "" },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: "   " },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: ["", ""] },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: ["  ", "\t"] },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: ["", sentinel] },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: 0 },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: false },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: Number.NaN },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: Number.POSITIVE_INFINITY },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: null },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: { nested: sentinel } },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { url: sentinel, note: "", optional: "   " },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      query: { ...absentFillers, url: sentinel },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/work/opportunity-preflight",
      query: { alpha: "one", beta: "two", note: "" },
      expect: { requestConstruction: "constructed", requiredKeyCount: 2, queryKeys: ["alpha", "beta"], paymentFailureCode: null },
    },
    {
      requestPath: "/work/opportunity-preflight",
      query: { alpha: "one", beta: "" },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 2, queryKeys: ["alpha"], paymentFailureCode: null },
    },
    {
      requestPath: "/work/opportunity-preflight",
      query: { alpha: ["", ""], beta: ["  ", "kept"] },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 2, queryKeys: ["beta"], paymentFailureCode: null },
    },
    {
      requestPath: "/work/opportunity-preflight",
      query: { alpha: 0, beta: false },
      expect: { requestConstruction: "constructed", requiredKeyCount: 2, queryKeys: ["alpha", "beta"], paymentFailureCode: null },
    },
    {
      requestPath: "/work/opportunity-preflight",
      query: { alpha: null, beta: { nested: true } },
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 2, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/read",
      query: { url: sentinel },
      expect: { requestConstruction: "undeclared", requiredKeyCount: 0, queryKeys: ["url"], paymentFailureCode: null },
    },
    {
      requestPath: "/extract/batch",
      method: "POST",
      status: 400,
      body: {},
      expect: { requestConstruction: "missing_required_input", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract/batch",
      method: "POST",
      status: 402,
      body: { urls: [sentinel, "https://beta.example/"] },
      expect: { requestConstruction: "constructed", requiredKeyCount: 1, queryKeys: [], paymentFailureCode: null },
    },
    {
      requestPath: "/extract",
      status: 402,
      headers: { "payment-signature": "not-a-credential", "user-agent": "curl/8.0" },
      query: { url: "", note: "" },
      expect: {
        requestConstruction: "missing_required_input",
        requiredKeyCount: 1,
        queryKeys: [],
        paymentFailureCode: "payment_verification_failed",
        paymentPresent: true,
      },
    },
    {
      requestPath: "/extract",
      status: 402,
      headers: { "payment-signature": "not-a-credential", "user-agent": "curl/8.0" },
      query: {},
      expect: {
        requestConstruction: "missing_required_input",
        requiredKeyCount: 1,
        queryKeys: [],
        paymentFailureCode: "missing_required_input",
        paymentPresent: true,
      },
    },
  ];

  for (const entry of cases) finish(entry);
  const digest = "ab".repeat(32);
  const decision = evaluateMcpTypedTelemetryOutcome({
    schemaVersion: "samedaydesk.mcp-typed-telemetry-input.v1",
    binding: {
      tool: "enrich",
      productSku: "samedaydesk-enrich",
      resource: "mcp://tool/enrich",
      issuedOfferDigest: digest,
    },
    request: { jsonrpc: "2.0", hasId: true, id: 7, method: "tools/call" },
    response: { hasId: true, id: 7, kind: "tool_result" },
    credential: { state: "verified", offerDigest: digest },
    execution: { state: "handler_success", handlerInvoked: true, resultIsError: false },
    settlement: { state: "succeeded", offerDigest: digest },
  });
  assert.equal(decision.action, "emit");
  telemetry.appendMcpTypedDecision(decision);
  await telemetry.flush();

  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  assert.equal(raw.includes(sentinel), false);
  assert.equal(raw.includes("private.example"), false);
  assert.equal(raw.includes("not-a-credential"), false);
  const rows = raw.trim().split("\n").map((line) => JSON.parse(line));
  const httpRows = rows.filter((row) => row.v === 3);
  assert.equal(httpRows.length, cases.length);
  httpRows.forEach((row, index) => {
    const expected = cases[index].expect;
    assert.equal(row.method, cases[index].method || "GET", cases[index].requestPath);
    assert.equal(row.route, cases[index].requestPath.startsWith("/extract/batch") ? "/extract/batch" : cases[index].requestPath);
    assert.equal(row.requestConstruction, expected.requestConstruction, `${cases[index].requestPath} ${index}`);
    assert.equal(row.requestConstructionRequiredKeyCount, expected.requiredKeyCount);
    assert.deepEqual(row.queryKeys, expected.queryKeys, `${cases[index].requestPath} ${index}`);
    assert.equal(row.paymentFailureCode, expected.paymentFailureCode);
    if (expected.paymentPresent) assert.equal(row.paymentPresent, true);
    assert.equal(JSON.stringify(row).includes(sentinel), false);
  });
  assert.equal(rows.filter((row) => row.v === 4).length, 1);

  const snapshot = await telemetry.snapshot({ days: 1 });
  const constructedChallenges = cases.filter((entry) => (
    entry.expect.requestConstruction === "constructed" && (entry.status || 402) === 402
  )).length;
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 0);
  assert.equal(snapshot.coverage.integrity.rotatedFile.unusableRecordCount, 0);
  assert.equal(snapshot.coverage.retainedParseableEventCount, cases.length);
  assert.equal(snapshot.mcpTyped.parseableRecordCount, 1);
  assert.equal(snapshot.constructedRequestEvents, constructedChallenges);
  assert.match(snapshot.requestConstructionPolicy, /shared presence predicate/);
  assert.match(snapshot.requestConstructionPolicy, /not backfilled/);
  assert.match(snapshot.requestConstructionPolicy, /do not alter payment-failure classification/);
  await rm(dataDir, { recursive: true, force: true });
});

test("old construction mismatches and damaged lines stay rejected without backfill", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-presence-reject-"));
  const mismatched = privacySafeEvent({
    ts: new Date(Date.now() - 60_000).toISOString(),
    id: "00000000-0000-4000-8000-0000000000b1",
    queryKeys: ["url"],
    requestConstruction: "missing_required_input",
    status: 402,
    result: "challenge",
  });
  await seedEventFiles(dataDir, { current: [mismatched] });
  await appendFile(
    path.join(dataDir, "commerce-events.ndjson"),
    "not-json\n{\"v\":99}\n",
  );
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "presence-reject-secret",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
  });
  const seeded = await telemetry.snapshot({ days: 1 });
  assert.equal(seeded.integrityStatus, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  assert.equal(seeded.coverage.integrity.currentFile.unusableRecordCount, 3);
  assert.equal(seeded.coverage.retainedParseableEventCount, 0);
  assert.equal(seeded.constructedRequestEvents, 0);

  await appendFile(path.join(dataDir, "commerce-events.ndjson"), "{");
  const torn = await telemetry.snapshot({ days: 1 });
  assert.equal(torn.coverage.integrity.currentFile.unusableRecordCount, 4);
  assert.equal(torn.coverage.retainedParseableEventCount, 0);
  assert.equal(torn.coverage.prospectiveTail.capacityWithheld, false);

  function finishDiscovery() {
    const listeners = new Map();
    telemetry.middleware({
      path: "/openapi.json",
      url: "/openapi.json",
      method: "GET",
      headers: { "user-agent": "Agent402/1.0" },
      query: {},
      ip: "203.0.113.61",
      socket: {},
    }, {
      statusCode: 200,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
    }, () => {});
    listeners.get("finish")();
  }
  finishDiscovery();
  await telemetry.flush();
  const fused = await telemetry.snapshot({ days: 1 });
  assert.equal(fused.coverage.retainedParseableEventCount, 0);
  assert.equal(fused.coverage.integrity.currentFile.unusableRecordCount, 4);
  finishDiscovery();
  await telemetry.flush();
  const later = await telemetry.snapshot({ days: 1 });
  assert.equal(later.coverage.retainedParseableEventCount, 1);
  assert.equal(later.coverage.integrity.currentFile.unusableRecordCount, 4);
  assert.equal(later.integrityStatus, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  const raw = await readFile(path.join(dataDir, "commerce-events.ndjson"), "utf8");
  assert.equal(raw.startsWith(`${JSON.stringify(mismatched)}\n`), true);
  assert.match(raw, /not-json/);
  assert.match(raw, /\{"v":99\}/);
  await rm(dataDir, { recursive: true, force: true });
});

test("a finished status of 0 stays outside the canonical range", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-status0-observed-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "status0-observed-secret",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
  });
  const listeners = new Map();
  telemetry.middleware({
    path: "/openapi.json",
    url: "/openapi.json",
    method: "GET",
    headers: { "user-agent": "Agent402/1.0" },
    query: {},
    ip: "203.0.113.62",
    socket: {},
  }, {
    statusCode: 0,
    once(name, listener) { listeners.set(name, listener); },
    getHeader() { return undefined; },
  }, () => {});
  listeners.get("finish")();
  await telemetry.flush();
  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  const row = JSON.parse(raw.trim());
  assert.equal(row.status, 0);
  assert.equal(row.requestConstruction, "not_measured");
  const snapshot = await telemetry.snapshot({ days: 1 });
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_UNUSABLE_RECORDS);
  assert.equal(snapshot.coverage.integrity.currentFile.unusableRecordCount, 1);
  assert.equal(snapshot.coverage.retainedParseableEventCount, 0);
  await rm(dataDir, { recursive: true, force: true });
});

test("agent-surface budget audit keeps its paid server event and does not mint customers", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-surface-budget-event-"));
  const telemetry = createCommerceTelemetry({
    dataDir,
    secret: "surface-budget-event-secret",
    externalSince: "2020-01-01T00:00:00.000Z",
    requestConstructionSince: "2020-01-01T00:00:00.000Z",
    credentialAttemptSince: "2020-01-01T00:00:00.000Z",
    agentDiscoverySince: "2020-01-01T00:00:00.000Z",
  });
  const sentinel = "https://private.example/budget-origin-do-not-store";
  const route = "/distribution/agent-surface-budget-audit";
  function finish({ requestPath, query = {}, status = 402, headers = {} }) {
    const listeners = new Map();
    const headersSent = [];
    telemetry.middleware({
      path: requestPath,
      url: requestPath,
      method: "GET",
      headers,
      query,
      ip: "203.0.113.70",
      socket: {},
    }, {
      statusCode: status,
      headersSent: false,
      once(name, listener) { listeners.set(name, listener); },
      getHeader() { return undefined; },
      setHeader(name, value) { headersSent.push([name, value]); },
      append(name, value) { headersSent.push([name, value]); },
    }, () => {});
    // Excluded routes return before registering a finish listener. That omission is the event.
    const listener = listeners.get("finish");
    if (listener) listener();
    return headersSent;
  }

  const shares = [
    finish({
      requestPath: route,
      headers: { "user-agent": "curl/8.0" },
      query: { origin: sentinel },
    }),
    finish({
      requestPath: route,
      headers: { "user-agent": "Agent402/1.0" },
      query: {},
    }),
    finish({
      requestPath: route,
      headers: { "user-agent": "SameDayDesk-monitor" },
      query: { origin: sentinel },
    }),
    finish({
      requestPath: route,
      headers: { "user-agent": "curl/8.0", "payment-signature": "not-a-credential" },
      query: {},
    }),
    finish({
      requestPath: "/distribution/not-a-catalog-route",
      status: 404,
      headers: { "user-agent": "Agent402/1.0" },
    }),
    finish({
      requestPath: "/commerce/caller-result-feedback",
      status: 200,
      headers: { "user-agent": "curl/8.0" },
    }),
  ];
  assert.equal(shares.flat().some(([, value]) => String(value).includes("caller-result")), false);
  await telemetry.flush();

  const raw = await readFile(telemetry.paths.currentPath, "utf8");
  assert.equal(raw.includes(sentinel), false);
  assert.equal(raw.includes("not-a-credential"), false);
  const rows = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 5);
  assert.equal(rows.some((row) => row.route === "/commerce/caller-result-feedback"), false);

  const [external, crawler, owner, paidAttempt, collapsed] = rows;
  assert.equal(external.route, route);
  assert.equal(external.kind, "paid");
  assert.equal(external.matched, true);
  assert.equal(external.result, "challenge");
  assert.equal(external.originClass, "external");
  assert.equal(external.requestConstruction, "constructed");
  assert.equal(external.requestConstructionRequiredKeyCount, 1);
  assert.deepEqual(external.queryKeys, ["origin"]);
  assert.equal(external.paymentPresent, false);
  assert.equal(external.paymentFailureCode, null);
  assert.equal(external.settlementReference, null);

  assert.equal(crawler.route, route);
  assert.equal(crawler.kind, "paid");
  assert.equal(crawler.originClass, "crawler");
  assert.equal(crawler.agentDiscoverySource, "agent402");
  assert.equal(crawler.requestConstruction, "missing_required_input");
  assert.deepEqual(crawler.queryKeys, []);
  assert.equal(crawler.result, "challenge");

  assert.equal(owner.originClass, "owner_monitor");
  assert.equal(owner.route, route);
  assert.equal(owner.result, "challenge");

  assert.equal(paidAttempt.route, route);
  assert.equal(paidAttempt.paymentPresent, true);
  assert.equal(paidAttempt.paymentFailureCode, "missing_required_input");
  assert.equal(paidAttempt.paymentFailureEvidence, "request_shape");
  assert.equal(paidAttempt.result, "challenge");
  assert.equal(paidAttempt.settlementReference, null);
  assert.equal(paidAttempt.originClass, "external");

  assert.equal(collapsed.route, "/distribution/*");
  assert.equal(collapsed.kind, "unmatched");
  assert.equal(collapsed.matched, false);
  assert.equal(collapsed.result, "unmatched");

  const rare = await readFile(telemetry.paths.rareFunnelPath, "utf8");
  assert.equal(rare.includes(sentinel), false);
  const rareRows = rare.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rareRows.length, 1);
  assert.equal(rareRows[0].id, paidAttempt.id);
  assert.equal(rareRows[0].route, route);
  assert.equal(rareRows[0].usefulness, "unknown");
  assert.equal(rareRows[0].result, "challenge");

  const snapshot = await telemetry.snapshot({ days: 90 });
  assert.equal(snapshot.integrityStatus, COMMERCE_INTEGRITY_OK);
  assert.equal(snapshot.requestedWindowComplete, false);
  assert.equal(snapshot.requestedWindowCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  assert.equal(snapshot.actorContinuity.distinctPeople, null);
  assert.equal(snapshot.actorContinuity.newUsers, null);
  assert.equal(snapshot.byResult.paid_success ?? 0, 0);
  assert.equal(snapshot.paidSuccessActors, 0);
  assert.equal(snapshot.independentPaidSuccessActors, 0);
  assert.equal(snapshot.externalEvents, 2);
  assert.equal(snapshot.constructedRequestByRoute[route], 1);
  assert.equal(snapshot.agentDiscoveryByRoute[route], 1);
  const customerCounterKeys = [];
  JSON.stringify(snapshot, (key, value) => {
    if (/^customers?$/i.test(key) || /customerCount|newCustomers|customerActors/i.test(key)) {
      customerCounterKeys.push(key);
    }
    if (key === "customerDemand") assert.equal(value, "unknown");
    return value;
  });
  assert.deepEqual(customerCounterKeys, []);

  const proofContract = callerResultFeedbackPublicContract();
  assert.equal(proofContract.optional, true);
  assert.equal(proofContract.charged, false);
  assert.equal(proofContract.payerIdentity, false);
  assert.equal(proofContract.usefulness, "unknown");
  assert.equal(classifyCommerceRoute(proofContract.path).kind, "excluded");
  const proofKey = "later-agent-proof-share-key-32bx";
  const shared = issueCallerResultFeedbackToken({
    key: proofKey,
    eventId: external.id,
    method: "GET",
    route: "/extract",
    requestDigest: "ab".repeat(32),
    responseDigest: "cd".repeat(32),
  });
  assert.equal(typeof shared, "string");
  const readBack = readCallerResultFeedbackToken(shared, proofKey);
  assert.equal(readBack.ok, true);
  assert.equal(readBack.claims.eventId, external.id);
  assert.equal(readBack.claims.route, "/extract");
  assert.equal(readBack.claims.channel, "http");
  assert.equal(raw.includes(shared), false);
  assert.equal(rare.includes(shared), false);
  assert.equal(issueCallerResultFeedbackToken({
    key: proofKey,
    eventId: external.id,
    method: "GET",
    route,
    requestDigest: "ab".repeat(32),
    responseDigest: "cd".repeat(32),
  }), null);
  await rm(dataDir, { recursive: true, force: true });
});

test("the demand report counts later UTC-day returns and joins parseable attempts within each first-challenge cohort", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "commerce-cohorts-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const today = new Date().toISOString().slice(0, 10);
  const now = Date.parse(today + "T00:00:00Z");
  const day = 86_400_000;
  const at = (daysAgo, minutes) => new Date(now - daysAgo * day + minutes * 60_000).toISOString();
  const first = at(2, 23 * 60 + 30);
  const second = at(1, 10);
  const third = new Date().toISOString();
  let ordinal = 0;
  const row = (attrs) => privacySafeEvent({
    id: "00000000-0000-4000-8000-" + (++ordinal).toString().padStart(12, "0"),
    originClass: "external",
    agentDiscoverySource: null,
    ...(attrs.paymentPresent && {
      paymentFailureCode: "payment_verification_failed", paymentActor: "f".repeat(24),
    }),
    ...attrs,
  });
  const firstActor = "a".repeat(24);
  const sameDayActor = "b".repeat(24);
  const laterPayer = "c".repeat(24);
  const crawler = "d".repeat(24);
  const noChallenge = "e".repeat(24);
  await seedEventFiles(dataDir, {
    rotated: [
      row({ ts: at(2, 23 * 60 + 25), actor: sameDayActor, paymentPresent: true, paymentCredentialParsed: true, paymentProtocol: "x402" }),
      row({ ts: first, actor: firstActor }),
      row({ ts: first, actor: sameDayActor }),
      row({ ts: at(2, 23 * 60 + 32), actor: sameDayActor }),
      row({ ts: second, actor: laterPayer, originClass: "external" }),
      row({ ts: second, actor: crawler, originClass: "crawler", agentDiscoverySource: "openai-user" }),
    ],
    current: [
      row({ ts: third, actor: firstActor }),
      row({ ts: third, actor: laterPayer, paymentPresent: true, paymentCredentialParsed: true, paymentProtocol: "x402" }),
      row({ ts: third, actor: noChallenge, paymentPresent: true, paymentCredentialParsed: true, paymentProtocol: "x402" }),
      row({ ts: third, actor: crawler, agentDiscoverySource: "openai-user", paymentPresent: true, paymentCredentialParsed: true, paymentProtocol: "x402" }),
      row({ ts: third, actor: sameDayActor, originClass: "internal" }),
    ],
  });
  const telemetry = createCommerceTelemetry({ dataDir, secret: "cohort-fixture" });
  const report = (await telemetry.snapshot({ days: 14 })).firstChallengeCohorts;
  assert.equal(report.externalCredentialAttemptCoverage, COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW);
  const external = report.populations.find(({ population }) => population === "external");
  assert.deepEqual(external.cohorts, [
    { firstChallengeDay: first.slice(0, 10), challengedActors: 2, laterDayReturnedActors: 1, attemptedPaymentActors: 0 },
    { firstChallengeDay: second.slice(0, 10), challengedActors: 1, laterDayReturnedActors: 1, attemptedPaymentActors: 1 },
  ]);
  const declared = report.populations.find(({ population }) => population === "declared_crawler");
  assert.deepEqual(declared.cohorts, [
    { firstChallengeDay: second.slice(0, 10), challengedActors: 1, laterDayReturnedActors: 1, attemptedPaymentActors: 1 },
  ]);
  for (const actor of [firstActor, sameDayActor, laterPayer, crawler, noChallenge]) {
    assert.equal(JSON.stringify(report).includes(actor), false);
  }
});
