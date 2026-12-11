import { constants as journalFs } from "node:fs";
import { normalizeExtractionTrialReason, normalizeExtractionTrialOperation, normalizeExtractionTrialTransport } from "./extraction-trial-reason.mjs";
import { PAGE_CHANGE_REFUSAL_POLICY, PAGE_CHANGE_REFUSAL_SCHEMA, normalizePageChangeRefusal, pageChangeRefusalFromCode } from "./page-change-refusal.mjs";
import { authenticateJournalCut, isJournalCutRecord } from "./commerce-journal-cut-auth.mjs";
import { admitCommerceJournal, drainJournalObservations, noteJournalRotation, noteJournalWrite, noteJournalFault, observeContinuationTransmission, registerJournalProducer, registerJournalTaskBinding } from "./commerce-journal-admission.mjs";
import {
  attemptSegmentName,
  prospectiveTailReport,
  resolveProspectiveRetention,
} from "./commerce-prospective-retention.mjs";
export {
  COMMERCE_PROSPECTIVE_MAX_AGE_MS,
  COMMERCE_PROSPECTIVE_SEGMENT_COUNT,
  COMMERCE_PROSPECTIVE_SEGMENT_LIMIT,
  COMMERCE_PROSPECTIVE_TAIL_SCHEMA,
  COMMERCE_SEGMENT_READ_SLACK_BYTES,
  resolveProspectiveRetention,
} from "./commerce-prospective-retention.mjs";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getAddress } from "viem";
import { requestCallerObservations } from "./caller-attribution.mjs";
import { createAttributionIngress, safeIngressObservation } from "./traffic-ingress.mjs";
import { PAID_SUCCESS_V2, paidSuccessCallerObservations } from "./http-delivery-evidence/historical.mjs";
import { canonicalMcpFunnelRow, mcpFunnelRow, summarizeMcpFunnel } from "./mcp-funnel.mjs";
import { attachCallerResultFeedbackHeader } from "./caller-result-feedback.mjs";
import { appendFile, chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Credential } from "mppx";
import { classifyDiscoveryRequestConstruction, isDiscoveryQueryValuePresent } from "./discovery-contract.mjs";
import {
  EXTRACT_BATCH_METHOD,
  EXTRACT_BATCH_PATH,
} from "./extract-batch-config.mjs";
import {
  EXTRACT_BATCH_INPUT_SHAPE_CONTRACT,
  extractBatchInputRefusalDeclaration,
  observedExtractBatchInputRefusalShape,
  readExtractBatchInputRefusalShape,
  normalizeExtractBatchInput,
  readExtractBatchInputRefusalCode,
} from "./extract-batch.mjs";
import {
  authorizeOutcomeBinding,
  buildHttpFinishForwardRecords,
  buildTaskRefRecord,
  createForwardOutcomeWriter,
  sealCausalCommerceEvent,
} from "./commerce-outcome-binding.mjs";
import { bindMerchantHttpDeliveryContracts } from "./http-delivery-evidence/bind-merchant-contracts.mjs";
import {
  MCP_DELIVERY_FILENAME,
  isSupportedTarget,
  MAX_RESPONSE_BYTES,
  openStore,
  publicPaidDiagnosticMeasurement,
  recordFromObservedMcpDelivery,
  recordFromObservedResponse,
  SETTLEMENT_CLASS,
  VALIDATION_FILENAME,
} from "./http-delivery-evidence/index.mjs";
import { sealStreamedHttpCapture } from "./http-delivery-evidence/observation.mjs";
import { isReceiptReferralId } from "./receipt-referral.mjs";
import {
  PAID_OPERATION_PATH,
  PAID_USEFUL_JOURNEY_HEADER,
  paidUsefulJourneyMetadata,
  parsePaidUsefulJourneyHeader,
} from "./paid-useful-journey.mjs";
import { rememberLineageEvents } from "./commerce-payment-evidence.mjs";

const CRAWLER_PATTERN = /bot|crawler|spider|slurp|uptime|monitor|observer|probe|indexer|headless|preview|liveness|healthcheck|sentineloracle|mcpbeat|agentreeve|agent402|trust[- ]?oracle/i;
const EXPLOIT_PROBE_PATH_PATTERN = /(?:^|\/)\.(?:env|git)(?:[./]|$)|^\/(?:wp-admin|wp-login\.php|wp-json|xmlrpc\.php)(?:\/|$)|^\/(?:api\/)?(?:config|env|settings)(?:[./]|$)|^\/js\/(?:config|env)\.js$/i;
const PAYMENT_HEADERS = ["payment-signature", "x-payment", "x-payment-signature"];
const PAYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const TRANSACTION_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const PAYMENT_CLASSES = new Set(["internal", "validation", "incentivized", "affiliated", "independent"]);
const SEMANTIC_UNMATCHED_ROUTE_PATTERN = /(?:morpho|liquidat|underwrit|protect|risk|readiness|audit|schema|enrich|extract|wallet|payment|settle|receipt|bount|opportunit|reputation|research|scan)/i;
const POLICY_CONTRACT_FUNNELS = Object.freeze({
  exactAction: Object.freeze({
    contractRoute: "/schemas/wallet-policy-conformance-v1.json",
    paidRoute: "/security/wallet-policy-conformance",
  }),
  stateful: Object.freeze({
    contractRoute: "/schemas/stateful-wallet-policy-conformance-v1.json",
    paidRoute: "/security/stateful-wallet-policy-conformance",
  }),
});
const OWNER_MONITOR_USER_AGENT_PATTERN = /^SameDayDesk(?:[- /]|[A-Z])/i;
const MCP_TRANSPORT_PROBE_ROUTES = new Set(["/mcp/sse", "/mcp/messages", "/mcp/tools", "/mcp/events"]);
// Every nested array is one required group; any key in that group satisfies it.
// Keep this map smaller than the route catalog and add only requirements proven
// by the first-party request handlers. Unknown routes remain explicit unknowns.
const REQUIRED_QUERY_KEY_GROUPS_BY_ROUTE = new Map([
  ["/extract", [["url"]]],
  ["/read", [["url"]]],
  ["/scan", [["repo"]]],
  ["/schemaforge", [["site"]]],
  ["/enrich", [["domain", "url"]]],
  ["/wallet-enrich", [["address", "wallet", "addr"]]],
  ["/deep-audit", [["domain", "url"]]],
  ["/defi/morpho-position", [["address", "wallet", "borrower"]]],
  ["/defi/morpho-protection", [["address", "wallet", "borrower"]]],
  ["/defi/morpho-market-underwrite", [["marketId", "market", "id"]]],
  ["/defi/morpho-preliquidation-replay", [["transactionHash", "tx", "hash"]]],
  ["/distribution/agent-discoverability-audit", [["origin"], ["intent"]]],
  ["/commerce/payment-offer-preflight", [["url"]]],
  ["/commerce/seller-integrity-audit", [["origin"], ["route"]]],
  ["/commerce/contract-qualified-search", [["query"], ["requiredPaths"]]],
  ["/distribution/agent-surface-budget-audit", [["origin"]]],
  ["/data/careers-board", [["board", "company"]]],
]);
const AI_PROVIDER_SOURCE_PATTERNS = [
  ["openai-search", /\bOAI-SearchBot\b/i],
  ["openai-user", /\bChatGPT-User\b/i],
  ["openai-training", /\bGPTBot\b/i],
  ["anthropic-search", /\bClaude-SearchBot\b/i],
  ["anthropic-user", /\bClaude-User\b/i],
  ["anthropic-training", /\bClaudeBot\b/i],
  ["perplexity-search", /\bPerplexityBot\b/i],
  ["perplexity-user", /\bPerplexity-User\b/i],
  ["google-vertex-agent", /\bGoogle-CloudVertexBot\b/i],
];
const AGENT_DISCOVERY_SOURCE_PATTERNS = [
  ["agent402", /agent402/i],
  ["coinbase-bazaar", /(?:coinbase|\bcdp\b).*(?:x402|bazaar)|(?:x402|bazaar).*(?:coinbase|\bcdp\b)/i],
  ["circle-agent-marketplace", /circle.*(?:agent|x402)|(?:agent|x402).*circle/i],
  ["mcp-registry", /mcp[- /]?registry|modelcontextprotocol/i],
  ["smithery", /smithery/i],
  ["glama", /glama/i],
  ["mppscan", /mppscan/i],
  ["mpp-ecosystem", /(?:^|[^a-z])mpp(?:[^a-z]|$)|tempo.*payment/i],
  ["agentcash", /agentcash/i],
  ["a2a-ecosystem", /(?:^|[^a-z0-9])a2a(?:[^a-z0-9]|$)|agent[- ]?card/i],
  ...AI_PROVIDER_SOURCE_PATTERNS,
];
const DECLARED_AGENT_DISCOVERY_SOURCES = new Map([
  ["agent-skills-v1", "agent-skills"],
  ["agentictrade-v1", "agentictrade"],
  ["agentverse-a2a-v1", "agentverse"],
  ["aws-agentcore-v1", "aws-agentcore"],
  ["agentcash-v1", "agentcash"],
  ["claude-code-marketplace-v1", "claude-code-marketplace"],
  ["goose-native-v1", "goose-native"],
]);
const CANONICAL_AGENT_DISCOVERY_SOURCES = new Set([
  ...AGENT_DISCOVERY_SOURCE_PATTERNS.map(([source]) => source),
  ...DECLARED_AGENT_DISCOVERY_SOURCES.values(),
  "generic-agent-indexer",
  "declared-receipt-referral",
]);

const EXACT_ROUTES = new Map([
  ["/trial/extract", { route: "/trial/extract", kind: "free" }],
  ["/recipes/page-change", { route: "/recipes/page-change", kind: "free" }],
  // Known free calls use the existing non-paid request classification.
  ...["deliver", "reuse", "accept", "review"].map((command) => {
    const route = `/commerce/scoped-repair/${command}`;
    return [route, { route, kind: "unmatched" }];
  }),
  ["/", { route: "/", kind: "discovery" }],
  ["/healthz", { route: "/healthz", kind: "excluded" }],
  ["/.well-known/x402", { route: "/.well-known/x402", kind: "discovery" }],
  ["/.well-known/x402.json", { route: "/.well-known/x402", kind: "discovery" }],
  ["/x402.json", { route: "/.well-known/x402", kind: "discovery" }],
  ["/api/x402", { route: "/.well-known/x402", kind: "discovery" }],
  ["/.well-known/402index-verify.txt", { route: "/.well-known/402index-verify.txt", kind: "excluded" }],
  ["/.well-known/glama.json", { route: "/.well-known/glama.json", kind: "discovery" }],
  ["/.well-known/agent-card.json", { route: "/.well-known/agent-card.json", kind: "discovery" }],
  ["/.well-known/agent.json", { route: "/.well-known/agent-card.json", kind: "discovery" }],
  ["/llms.txt", { route: "/llms.txt", kind: "discovery" }],
  ["/skill.md", { route: "/skill.md", kind: "discovery" }],
  ["/SKILL.md", { route: "/skill.md", kind: "discovery" }],
  ["/.well-known/skills", { route: "/.well-known/skills/index.json", kind: "discovery" }],
  ["/.well-known/skills/", { route: "/.well-known/skills/index.json", kind: "discovery" }],
  ["/.well-known/skills/index.json", { route: "/.well-known/skills/index.json", kind: "discovery" }],
  ["/.well-known/skills/web-extract", { route: "/.well-known/skills/web-extract/SKILL.md", kind: "discovery" }],
  ["/.well-known/skills/web-extract/SKILL.md", { route: "/.well-known/skills/web-extract/SKILL.md", kind: "discovery" }],
  ["/.well-known/skills/page-change", { route: "/.well-known/skills/page-change/SKILL.md", kind: "discovery" }],
  ["/.well-known/skills/page-change/SKILL.md", { route: "/.well-known/skills/page-change/SKILL.md", kind: "discovery" }],
  ["/.well-known/skills/explicit-record", { route: "/.well-known/skills/explicit-record/SKILL.md", kind: "discovery" }],
  ["/.well-known/skills/explicit-record/SKILL.md", { route: "/.well-known/skills/explicit-record/SKILL.md", kind: "discovery" }],
  ["/robots.txt", { route: "/robots.txt", kind: "discovery" }],
  ["/sitemap.xml", { route: "/sitemap.xml", kind: "discovery" }],
  ["/openapi.json", { route: "/openapi.json", kind: "discovery" }],
  ["/openapi.yaml", { route: "/openapi.json", kind: "discovery" }],
  ["/swagger.json", { route: "/openapi.json", kind: "discovery" }],
  ["/v0/cards.json", { route: "/v0/cards.json", kind: "discovery" }],
  ["/api/actions", { route: "/api/actions", kind: "discovery" }],
  ["/a2a", { route: "/a2a", kind: "discovery" }],
  ["/a2a/message:send", { route: "/a2a/message:send", kind: "discovery" }],
  ["/v0/commerce-demand.json", { route: "/v0/commerce-demand.json", kind: "excluded" }],
  ["/v0/ordinary-delivery-join.json", { route: "/v0/ordinary-delivery-join.json", kind: "excluded" }],
  ["/commerce/referral-recheck", { route: "/commerce/referral-recheck", kind: "excluded" }],
  ["/commerce/caller-result-feedback", { route: "/commerce/caller-result-feedback", kind: "excluded" }],
  ["/schemas/platform-health-card-v0.json", { route: "/schemas/platform-health-card-v0.json", kind: "discovery" }],
  ["/schemas/wallet-policy-conformance-v1.json", { route: "/schemas/wallet-policy-conformance-v1.json", kind: "discovery" }],
  ["/schemas/stateful-wallet-policy-conformance-v1.json", { route: "/schemas/stateful-wallet-policy-conformance-v1.json", kind: "discovery" }],
  ["/radar", { route: "/radar", kind: "discovery" }],
  ["/platforms", { route: "/platforms", kind: "discovery" }],
  ["/platforms/methodology", { route: "/platforms/methodology", kind: "discovery" }],
  ["/alerts", { route: "/alerts", kind: "discovery" }],
  ["/try/read", { route: "/try/read", kind: "discovery" }],
  ["/try/extract", { route: "/try/extract", kind: "discovery" }],
  ["/extract", { route: "/extract", kind: "paid" }],
  [EXTRACT_BATCH_PATH, { route: EXTRACT_BATCH_PATH, kind: "paid" }],
  ["/read", { route: "/read", kind: "paid" }],
  ["/scan", { route: "/scan", kind: "paid" }],
  ["/schemaforge", { route: "/schemaforge", kind: "paid" }],
  ["/enrich", { route: "/enrich", kind: "paid" }],
  ["/wallet-enrich", { route: "/wallet-enrich", kind: "paid" }],
  ["/deep-audit", { route: "/deep-audit", kind: "paid" }],
  ["/defi/morpho-position", { route: "/defi/morpho-position", kind: "paid" }],
  ["/defi/morpho-protection", { route: "/defi/morpho-protection", kind: "paid" }],
  ["/defi/morpho-market-underwrite", { route: "/defi/morpho-market-underwrite", kind: "paid" }],
  ["/defi/morpho-preliquidation-replay", { route: "/defi/morpho-preliquidation-replay", kind: "paid" }],
  ["/work/opportunity-preflight", { route: "/work/opportunity-preflight", kind: "paid" }],
  ["/distribution/agent-discoverability-audit", { route: "/distribution/agent-discoverability-audit", kind: "paid" }],
  // Exact paid catalog route. Collapsing it into /distribution/* drops the paid server event.
  ["/distribution/agent-surface-budget-audit", { route: "/distribution/agent-surface-budget-audit", kind: "paid" }],
  ["/commerce/payment-offer-preflight", { route: "/commerce/payment-offer-preflight", kind: "paid" }],
  ["/commerce/ein-intake-precheck", { route: "/commerce/ein-intake-precheck", kind: "paid" }],
  ["/commerce/seller-integrity-audit", { route: "/commerce/seller-integrity-audit", kind: "paid" }],
  // Free diagnosis is an exact unmatched route so the received producer records
  // it apart from the paid audit. It is not a price, a SKU, or a paid kind.
  ["/commerce/seller-repair-diagnosis", { route: "/commerce/seller-repair-diagnosis", kind: "unmatched", matched: true }],
  ["/commerce/contract-qualified-search", { route: "/commerce/contract-qualified-search", kind: "paid" }],
  ["/commerce/settlement-proof", { route: "/commerce/settlement-proof", kind: "paid" }],
  ["/chain/transaction-receipt", { route: "/chain/transaction-receipt", kind: "paid" }],
  ["/chain/solana-transaction-receipt", { route: "/chain/solana-transaction-receipt", kind: "paid" }],
  ["/security/wallet-policy-conformance", { route: "/security/wallet-policy-conformance", kind: "paid" }],
  ["/security/stateful-wallet-policy-conformance", { route: "/security/stateful-wallet-policy-conformance", kind: "paid" }],
  ["/gateway/commerce/payment-offer-preflight", { route: "/gateway/commerce/payment-offer-preflight", kind: "paid" }],
  ["/mcp", { route: "/mcp", kind: "paid" }],
  ["/data/careers-board", { route: "/data/careers-board", kind: "paid" }],
  ["/recipes/careers-board-cold", { route: "/recipes/careers-board-cold", kind: "discovery" }],
]);

// Classifier-produced public route forms only. Unmatched traffic is stored as
// `/${safePathSegment}/*` or `/:opaque`, never as an arbitrary private path.
const CLASSIFIER_ROUTE_MAX_LENGTH = 64;
const CLASSIFIER_UNMATCHED_ROUTE_FORM = /^\/(?:[a-z][a-z0-9_-]{0,39}|:opaque)\/\*$/;
const CANONICAL_CLASSIFIER_ROUTES = new Set([
  ...[...EXACT_ROUTES.values()].map((entry) => entry.route),
  ...MCP_TRANSPORT_PROBE_ROUTES,
  "/platforms/:platformId",
  "/go/:offer",
  "/integrations/:private",
  "/:opaque",
]);
const CANONICAL_ROUTE_METADATA = new Map([
  ...[...EXACT_ROUTES.values()].map((entry) => [entry.route, { kind: entry.kind, matched: true }]),
  ...[...MCP_TRANSPORT_PROBE_ROUTES].map((route) => [route, { kind: "unmatched", matched: false }]),
  ["/platforms/:platformId", { kind: "discovery", matched: true }],
  ["/go/:offer", { kind: "referral", matched: true }],
  ["/integrations/:private", { kind: "excluded", matched: true }],
  ["/:opaque", { kind: "unmatched", matched: false }],
]);
const WRITER_QUERY_KEY_LIMIT = 20;
const WRITER_QUERY_KEY_MAX_LENGTH = 64;
const WRITER_EVENT_ID_MAX_LENGTH = 36;
const WRITER_ACTOR_KEY_MAX_LENGTH = 24;
const WRITER_ACTOR_KEY_PATTERN = /^[0-9a-f]{24}$/;
const WRITER_EVENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WRITER_HTTP_METHOD_MAX_LENGTH = 16;
const WRITER_SETTLEMENT_NETWORK_MAX_LENGTH = 100;
const WRITER_SETTLEMENT_CURRENCY_MAX_LENGTH = 200;
const WRITER_SETTLEMENT_AMOUNT_MAX_LENGTH = 78;
const PAID_EVIDENCE_REQUEST_DOMAIN = "samedaydesk.commerce-paid-success-evidence.request.v1\0";
const PAID_EVIDENCE_CREDENTIAL_DOMAIN = "samedaydesk.commerce-paid-success-evidence.credential.v1\0";
const PAID_EVIDENCE_RESPONSE_DOMAIN = "samedaydesk.commerce-paid-success-evidence.response.v1\0";
const PAID_EVIDENCE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const PAID_EVIDENCE_RUNTIME_ATTRIBUTION = "http";
const PAID_EVIDENCE_VALIDATOR_VERDICT = "not_checked";
const PAID_EVIDENCE_VALIDATOR_AUTHORITY = "none";
const PAID_EVIDENCE_VALIDATOR_SOURCE = "http_runtime_not_checked";
export const RARE_FUNNEL_EVIDENCE_SCHEMA = "samedaydesk.commerce-rare-funnel-evidence.v1";
export const RARE_FUNNEL_CAPTURE_VERSION = "rare_funnel_capture_v1";
export const RARE_FUNNEL_RESET_POLICY =
  "append_until_rare_byte_rotation; no_historical_backfill; stream_rotation_independent";
const RARE_FUNNEL_CAPTURE_PROVENANCE = Object.freeze({
  httpMiddleware: "http_middleware",
  mcpTypedAdapter: "mcp_typed_adapter",
});
const RARE_FUNNEL_USEFULNESS_UNKNOWN = "unknown";
const RARE_FUNNEL_EVIDENCE_KEYS = Object.freeze([
  "actor",
  "agentDiscoverySource",
  "captureProvenance",
  "captureVersion",
  "id",
  "kind",
  "matched",
  "method",
  "originClass",
  "paymentActor",
  "paymentCredentialParsed",
  "paymentFailureCode",
  "paymentPresent",
  "paymentProtocol",
  "replayed",
  "result",
  "route",
  "schemaVersion",
  "status",
  "ts",
  "usefulness",
  "v",
]);
const DEFAULT_RARE_FUNNEL_MAX_BYTES = 1 * 1024 * 1024;
// Exact declared paid POST product whose unpaid 402/invalid-body/error rows
// remain measurement, unlike wallet-policy and other unsafe unpaid POSTs.
const MEASURED_UNPAID_PAID_POST_ROUTES = new Set([EXTRACT_BATCH_PATH]);
const EXTRACT_BATCH_REQUIRED_BODY_KEY_COUNT = 1;
const EXTRACT_BATCH_INPUT_REFUSAL_CONTRACT = extractBatchInputRefusalDeclaration();
const EXTRACT_BATCH_INPUT_REFUSAL_CODES = new Set(EXTRACT_BATCH_INPUT_REFUSAL_CONTRACT.codes);

function safePathSegment(value) {
  const segment = String(value || "").toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(segment)) return ":opaque";
  return segment;
}

export function classifyCommerceRoute(rawPath) {
  const pathname = String(rawPath || "/").split("?", 1)[0] || "/";
  const exact = EXACT_ROUTES.get(pathname);
  if (exact) return { ...exact, matched: true };
  if (/^\/platforms\/[^/]+$/.test(pathname)) {
    return { route: "/platforms/:platformId", kind: "discovery", matched: true };
  }
  if (/^\/go\/(topify|manychat)$/.test(pathname)) {
    return { route: "/go/:offer", kind: "referral", matched: true };
  }
  if (pathname.startsWith("/integrations/")) {
    return { route: "/integrations/:private", kind: "excluded", matched: true };
  }
  if (MCP_TRANSPORT_PROBE_ROUTES.has(pathname)) {
    return { route: pathname, kind: "unmatched", matched: false };
  }
  const first = pathname.split("/").filter(Boolean)[0];
  return {
    route: first ? `/${safePathSegment(first)}/*` : "/:opaque",
    kind: "unmatched",
    matched: false,
  };
}

/**
 * Measure POST /extract/batch body construction without retaining URL values.
 * Reuse the merchant's synchronous admission validator, including public HTTPS
 * URLs, bounds, optional fields and extra-key rejection. No DNS or source fetch.
 */
export function classifyExtractBatchRequestConstruction(body) {
  try {
    normalizeExtractBatchInput(body);
  } catch {
    return { status: "missing_required_input", requiredKeyCount: EXTRACT_BATCH_REQUIRED_BODY_KEY_COUNT };
  }
  return { status: "constructed", requiredKeyCount: EXTRACT_BATCH_REQUIRED_BODY_KEY_COUNT };
}

function isWriterMeasuredPaidExtractBatchPost(value) {
  return value.kind === "paid"
    && value.matched === true
    && value.method === EXTRACT_BATCH_METHOD
    && value.route === EXTRACT_BATCH_PATH;
}

function isExtractBatchInputRefusalObservation(value) {
  return isWriterMeasuredPaidExtractBatchPost(value)
    && value.status === 400
    && value.result === "validation_failure";
}

function acceptsExtractBatchInputRefusalCode(value, code) {
  return typeof code === "string"
    && EXTRACT_BATCH_INPUT_REFUSAL_CODES.has(code)
    && isExtractBatchInputRefusalObservation(value)
    && value.requestConstruction === "missing_required_input"
    && value.requestConstructionRequiredKeyCount === EXTRACT_BATCH_REQUIRED_BODY_KEY_COUNT
    && value.replayed === false
    && value.settlementReference === null
    && value.settlementAmountAtomic === null
    && value.settlementNetwork === null
    && value.settlementCurrency === null;
}

function acceptsExtractBatchInputRefusalShape(value, shape) {
  return acceptsExtractBatchInputRefusalCode(value, value.extractBatchInputRefusalCode)
    && readExtractBatchInputRefusalShape(shape, value.extractBatchInputRefusalCode) !== null;
}

function summarizeExtractBatchInputRefusals(events, windowCoverage) {
  const observations = events.filter(isExtractBatchInputRefusalObservation);
  const byCode = emptyCounts();
  let knownCodeEvents = 0;
  let knownShapeEvents = 0;
  const byShape = emptyCounts();
  for (const event of observations) {
    if (!acceptsExtractBatchInputRefusalCode(event, event.extractBatchInputRefusalCode)) continue;
    increment(byCode, event.extractBatchInputRefusalCode);
    knownCodeEvents += 1;
    if (acceptsExtractBatchInputRefusalShape(event, event.extractBatchInputRefusalShape)) {
      const shape = event.extractBatchInputRefusalShape;
      const key = `${event.extractBatchInputRefusalCode}:${shape.stage}:${shape.bodyType}:${shape.urlsType}:${shape.urlsCount ?? "none"}`;
      increment(byShape, key);
      knownShapeEvents += 1;
    }
  }
  return {
    shapeContract: EXTRACT_BATCH_INPUT_SHAPE_CONTRACT,
    knownShapeEvents,
    unknownShapeEvents: observations.length - knownShapeEvents,
    shapeCoverage: observations.length ? knownShapeEvents / observations.length : null,
    byShape,
    contract: EXTRACT_BATCH_INPUT_REFUSAL_CONTRACT.schemaVersion,
    retainedValidationEvents: observations.length,
    knownCodeEvents,
    unknownCodeEvents: observations.length - knownCodeEvents,
    codeCoverage: observations.length ? knownCodeEvents / observations.length : null,
    byCode,
    windowCoverage,
    usefulness: "unknown",
    policy: "Retained external POST /extract/batch HTTP 400 validation observations only, including the owning MCP HTTP hop. Codes come from the validator's strict static refusal contract. Optional shapes come from the observed owning validation stage with declared types and capped URL array counts, never caller contents. Missing or null historical codes and shapes stay unknown; parser failures have neither semantic codes nor shapes. Counts are retained observations, not complete-window zeroes, settlement, useful delivery, customers or demand. Existing observation eligibility and retention bounds apply.",
  };
}

function omitsUnpaidPaidPost({ kind, route, method, paymentPresent }) {
  if (kind !== "paid" || paymentPresent) return false;
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return false;
  return !(method === EXTRACT_BATCH_METHOD && MEASURED_UNPAID_PAID_POST_ROUTES.has(route));
}

function classifyWriterRequestConstruction({ kind, matched, method, route, query, body }) {
  if (kind === "paid" && method === "GET") {
    return classifyDiscoveryRequestConstruction(`GET ${route}`, query || {});
  }
  if (isWriterMeasuredPaidExtractBatchPost({ kind, matched, method, route })) {
    return classifyExtractBatchRequestConstruction(body);
  }
  return { status: "not_measured", requiredKeyCount: 0 };
}

function isConstructedRequestFunnelEvent(event) {
  if (event.kind !== "paid" || event.matched !== true) return false;
  if (event.requestConstruction !== "constructed") return false;
  if (event.method === "GET") return true;
  return isWriterMeasuredPaidExtractBatchPost(event);
}

function trafficPopulation(rows, { requestConstructionSinceMs, credentialAttemptSinceMs }) {
  let paidSuccesses = 0;
  let constructedChallenges = 0;
  let credentialAttempts = 0;
  for (const event of rows) {
    const result = eventResult(event);
    const observedAt = eventTimestampMs(event);
    if (result === "paid_success") paidSuccesses += 1;
    if (
      requestConstructionSinceMs !== null
      && observedAt !== null
      && observedAt >= requestConstructionSinceMs
      && isConstructedRequestFunnelEvent(event)
      && result === "challenge"
    ) {
      constructedChallenges += 1;
    }
    if (
      event.paymentPresent === true
      && event.kind === "paid"
      && event.matched === true
      && event.paymentCredentialParsed === true
      && (credentialAttemptSinceMs === null || (observedAt !== null && observedAt >= credentialAttemptSinceMs))
    ) {
      credentialAttempts += 1;
    }
  }
  return {
    events: rows.length,
    paidSuccesses,
    constructedChallenges,
    credentialAttempts,
    provedOutsideDemand: false,
    independentDemand: false,
  };
}

function buildTrafficProvenance({
  windowedEvents,
  externalEvents,
  requestConstructionSinceMs,
  credentialAttemptSinceMs,
}) {
  const byOrigin = {
    internal: [],
    owner_monitor: [],
    scanner: [],
    crawler: [],
  };
  for (const event of windowedEvents) {
    if (byOrigin[event.originClass]) byOrigin[event.originClass].push(event);
  }
  const options = { requestConstructionSinceMs, credentialAttemptSinceMs };
  // Read the origin class stored at capture. Do not re-identify old rows from
  // user-agent, address, timing, or worker count.
  return {
    schemaVersion: "samedaydesk.commerce-traffic-provenance.v1",
    historicalBackfill: false,
    readTimeIdentityBackfill: false,
    unattributedIsNotIndependent: true,
    selfReportedGrantsTrust: false,
    markerExpiry: "none",
    populations: {
      verifiedInternal: {
        ...trafficPopulation(byOrigin.internal, options),
        verification: "verified_internal_token",
        excludedFromExternalEvents: true,
      },
      selfReportedOwnerMonitor: {
        ...trafficPopulation(byOrigin.owner_monitor, options),
        verification: "unverified",
        excludedFromExternalEvents: true,
      },
      scanner: {
        ...trafficPopulation(byOrigin.scanner, options),
        verification: "unverified",
        excludedFromExternalEvents: true,
      },
      crawler: {
        ...trafficPopulation(byOrigin.crawler, options),
        verification: "unverified",
        excludedFromExternalEvents: true,
      },
      unattributedExternal: {
        ...trafficPopulation(externalEvents, options),
        verification: "unverified",
        excludedFromExternalEvents: false,
      },
    },
  };
}

function headerValue(headers, name) {
  try {
    const value = headers?.[name];
    return Array.isArray(value) ? value.join(",") : String(value || "");
  } catch {
    return "";
  }
}

export function classifyAgentDiscoverySource(userAgent) {
  const value = String(userAgent || "").slice(0, 1000);
  for (const [source, pattern] of AGENT_DISCOVERY_SOURCE_PATTERNS) {
    if (pattern.test(value)) return source;
  }
  return CRAWLER_PATTERN.test(value) ? "generic-agent-indexer" : null;
}

export function classifyDeclaredAgentDiscoverySource(value) {
  return DECLARED_AGENT_DISCOVERY_SOURCES.get(String(value || "").trim().toLowerCase()) || null;
}

export function listDeclaredAgentDiscoverySources() {
  return [...DECLARED_AGENT_DISCOVERY_SOURCES].map(([value, source]) => ({ value, source }));
}

const DECLARED_DISCOVERY_SOURCE_LABELS = new Set([
  ...DECLARED_AGENT_DISCOVERY_SOURCES.values(),
  "declared-receipt-referral",
]);
const OBSERVED_DISCOVERY_SOURCE_LABELS = new Set([
  ...AGENT_DISCOVERY_SOURCE_PATTERNS.map(([source]) => source),
  "generic-agent-indexer",
]);
const WRITER_DISCOVERY_SOURCE_KINDS = new Set([
  "declared_header",
  "declared_receipt_referral",
  "observed_user_agent",
  "none",
]);
export const LEDGER_DISCOVERY_SOURCE_KINDS = new Set([
  ...WRITER_DISCOVERY_SOURCE_KINDS,
  "unknown",
]);
const SOURCE_LABEL_MAX_LENGTH = 40;
const SOURCE_LABEL_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;

export function classifyCommerceDiscoverySourceSplit({
  declaredHeader = null,
  receiptReferral = false,
  observed = null,
} = {}) {
  const observedSource = typeof observed === "string" && observed.length > 0 ? observed : null;
  const declaredSource = receiptReferral
    ? "declared-receipt-referral"
    : (typeof declaredHeader === "string" && declaredHeader.length > 0 ? declaredHeader : null);
  const discoverySourceKind = receiptReferral
    ? "declared_receipt_referral"
    : declaredSource
      ? "declared_header"
      : observedSource
        ? "observed_user_agent"
        : "none";
  return {
    declaredAgentDiscoverySource: declaredSource,
    observedAgentDiscoverySource: observedSource,
    discoverySourceKind,
    agentDiscoverySource: declaredSource || observedSource || null,
  };
}

function hasMppAuthorization(headers) {
  return /(?:^|,)\s*Payment\s+[A-Za-z0-9_-]+/i.test(headerValue(headers, "authorization"));
}

function paymentProtocol(headers) {
  if (hasMppAuthorization(headers)) return "mpp";
  if (PAYMENT_HEADERS.some((name) => Boolean(headerValue(headers, name)))) return "x402";
  return null;
}

// The dual-stack runtime routes any present x402-family credential to the
// x402 middleware before considering MPP. Evidence must mirror that routing
// rule even though aggregate credential telemetry prefers a parseable MPP
// header over an unrelated malformed x402-family header.
function paidEvidencePaymentProtocol(headers) {
  if (PAYMENT_HEADERS.some((name) => Boolean(headerValue(headers, name)))) return "x402";
  if (hasMppAuthorization(headers)) return "mpp";
  return null;
}

function exactPaymentCredential(headers, protocol) {
  if (protocol === "mpp") {
    return Credential.extractPaymentScheme(headerValue(headers, "authorization"));
  }
  if (protocol === "x402") {
    return PAYMENT_HEADERS.map((name) => headerValue(headers, name)).find(Boolean) || null;
  }
  return null;
}

function runtimePaymentProtocol(res) {
  const protocol = res?.locals?.samedaydeskPayment?.protocol;
  return protocol === "x402" || protocol === "mpp" ? protocol : null;
}

function updateLengthFramed(hash, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  hash.update(length);
  hash.update(bytes);
}

function paidEvidenceRequestDigest(method, target, rawBody) {
  const hash = createHash("sha256");
  hash.update(PAID_EVIDENCE_REQUEST_DOMAIN, "utf8");
  updateLengthFramed(hash, method);
  updateLengthFramed(hash, target);
  updateLengthFramed(hash, rawBody);
  return hash.digest("hex");
}

function paidEvidenceCredentialFingerprint(secret, credential) {
  const hmac = createHmac("sha256", secret);
  hmac.update(PAID_EVIDENCE_CREDENTIAL_DOMAIN, "utf8");
  updateLengthFramed(hmac, credential);
  return hmac.digest("hex");
}

function responseChunkBytes(chunk, encoding) {
  if (chunk === undefined || chunk === null) return null;
  if (typeof chunk === "string") {
    return Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined);
  }
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return null;
}

function httpDeliverySettlementClass() {
  return process.env.HTTP_DELIVERY_EVIDENCE_SETTLEMENT_CLASS === "simulated"
    ? SETTLEMENT_CLASS.SIMULATED
    : SETTLEMENT_CLASS.REAL_UNVERIFIED;
}

function buildHttpDeliveryValidationRecord({
  method,
  resource,
  responseBytes,
  responseDigest,
  responseByteLength,
  merchantHttpStatus,
  settlementReference,
  payerClass,
  paidEvidenceId,
  requestDigest = null,
  observation = null,
}) {
  try {
    if (!isSupportedTarget(method, resource)) return null;
    bindMerchantHttpDeliveryContracts();
    return recordFromObservedResponse({
      method,
      resource,
      responseBytes,
      responseDigest,
      responseByteLength,
      merchantHttpStatus,
      settlementClass: httpDeliverySettlementClass(),
      settlementReference,
      payerClass: payerClass || "unclassified",
      paidEvidenceId,
      requestDigest,
      observation,
    });
  } catch {
    return null;
  }
}

function responseBodyIsTransferred(method, statusCode) {
  const status = Number(statusCode);
  return method !== "HEAD"
    && !(status >= 100 && status < 200)
    && status !== 204
    && status !== 304;
}

export function capturePaidEvidenceResponseDigest(res, method, resource = "", options = {}) {
  const onCompleteBody = typeof options?.onCompleteBody === "function" ? options.onCompleteBody : null;
  const hash = createHash("sha256");
  hash.update(PAID_EVIDENCE_RESPONSE_DOMAIN, "utf8");
  const observed = [];
  let retainedLength = 0;
  let actualLength = 0;
  let valid = true;
  let finalized = false;
  let endObserved = false;
  const retainBodies = isSupportedTarget(String(method || "GET").toUpperCase(), resource);

  const observe = (chunk, encoding) => {
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    try {
      const view = responseChunkBytes(chunk, encoding);
      if (!view) {
        valid = false;
        return;
      }
      if (!responseBodyIsTransferred(method, res.statusCode)) return;
      hash.update(view);
      actualLength += view.length;
      if (!retainBodies || retainedLength >= MAX_RESPONSE_BYTES) return;
      const take = Math.min(view.length, MAX_RESPONSE_BYTES - retainedLength);
      observed.push(Buffer.from(view.subarray(0, take)));
      retainedLength += take;
    } catch {
      valid = false;
    }
  };

  let originalWrite = null;
  let originalEnd = null;
  try {
    if (typeof res.write === "function") {
      originalWrite = res.write;
      res.write = function paidEvidenceWrite(chunk, encoding) {
        observe(chunk, encoding);
        try {
          return Reflect.apply(originalWrite, this, arguments);
        } catch (error) {
          valid = false;
          throw error;
        }
      };
    }
    if (typeof res.end === "function") {
      originalEnd = res.end;
      res.end = function paidEvidenceEnd(chunk, encoding) {
        endObserved = true;
        observe(chunk, encoding);
        if (valid && onCompleteBody && !res.headersSent) {
          try {
            onCompleteBody({
              digest: hash.copy().digest("hex"),
              byteLength: actualLength,
            });
          } catch {
            // A feedback advertisement cannot change or delay the paid body.
          }
        }
        try {
          return Reflect.apply(originalEnd, this, arguments);
        } catch (error) {
          valid = false;
          throw error;
        }
      };
    }
  } catch {
    valid = false;
    try {
      if (originalWrite) res.write = originalWrite;
      if (originalEnd) res.end = originalEnd;
    } catch {
      // A hostile response object cannot produce paid evidence.
    }
  }

  return () => {
    if (finalized || !valid || !originalEnd || !endObserved) return null;
    finalized = true;
    try {
      const digest = hash.digest("hex");
      const bytes = observed.length ? Buffer.concat(observed, retainedLength) : Buffer.alloc(0);
      return {
        digest,
        bytes,
        byteLength: actualLength,
        retainedByteLength: retainedLength,
        observation: sealStreamedHttpCapture({
          digest,
          byteLength: actualLength,
          bytes,
          method: String(method || "GET").toUpperCase(),
          resource,
        }),
      };
    } catch {
      return null;
    }
  };
}

function offeredPaymentProtocols(res) {
  const offered = [];
  if (/(?:^|,)\s*Payment\s+/i.test(String(res.getHeader?.("www-authenticate") || ""))) {
    offered.push("mpp");
  }
  if (res.getHeader?.("payment-required") || res.getHeader?.("x-payment-required")) {
    offered.push("x402");
  }
  return offered;
}

function safeEqual(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function normalizeCommercePayerClasses(value) {
  if (value === undefined || value === null || value === "") return new Map();
  let entries = value;
  if (typeof entries === "string") {
    try {
      entries = JSON.parse(entries);
    } catch {
      throw new Error("COMMERCE_PAYER_CLASSES must be valid JSON");
    }
  }
  if (!Array.isArray(entries) || entries.length > 100) {
    throw new Error("commerce payer classes must be an array of at most 100 entries");
  }
  const normalized = new Map();
  for (const entry of entries) {
    const address = String(entry?.address || "").toLowerCase();
    const paymentClass = String(entry?.class || "").toLowerCase();
    if (!EVM_ADDRESS_PATTERN.test(address)) throw new Error("commerce payer class address is invalid");
    if (!PAYMENT_CLASSES.has(paymentClass)) throw new Error("commerce payer class is invalid");
    if (normalized.has(address) && normalized.get(address) !== paymentClass) {
      throw new Error("commerce payer address has conflicting classes");
    }
    normalized.set(address, paymentClass);
  }
  return normalized;
}

export function knownPaymentClass(value) {
  return PAYMENT_CLASSES.has(value) || value === "unclassified" ? value : null;
}

function decodePaymentMetadata(headers) {
  const encoded = PAYMENT_HEADERS.map((name) => headerValue(headers, name)).find(Boolean);
  if (encoded) {
    try {
      const payload = JSON.parse(Buffer.from(encoded.trim(), "base64").toString("utf8"));
      const payerCandidate = payload?.payload?.authorization?.from || payload?.payload?.from || null;
      const paymentIdCandidate = payload?.extensions?.["payment-identifier"]?.info?.id || null;
      const accepted = payload?.accepted;
      const payer = EVM_ADDRESS_PATTERN.test(String(payerCandidate || ""))
        ? String(payerCandidate).toLowerCase()
        : null;
      const credentialParsed = payload?.x402Version === 2
        && accepted?.scheme === "exact"
        && typeof accepted?.network === "string"
        && /^eip155:\d+$/.test(accepted.network)
        && /^\d+$/.test(String(accepted?.amount || ""))
        && EVM_ADDRESS_PATTERN.test(String(accepted?.asset || ""))
        && EVM_ADDRESS_PATTERN.test(String(accepted?.payTo || ""))
        && Boolean(payer);
      return {
        credentialParsed,
        payer: credentialParsed ? payer : null,
        paymentId: credentialParsed && PAYMENT_ID_PATTERN.test(String(paymentIdCandidate || ""))
          ? String(paymentIdCandidate)
          : null,
      };
    } catch {
      return { credentialParsed: false, payer: null, paymentId: null };
    }
  }

  const serialized = Credential.extractPaymentScheme(headerValue(headers, "authorization"));
  if (!serialized) return { credentialParsed: false, payer: null, paymentId: null };
  try {
    const credential = Credential.deserialize(serialized);
    const request = credential?.challenge?.request;
    const chainId = Number(request?.methodDetails?.chainId);
    const payerCandidate = credential?.payload?.from;
    const payer = EVM_ADDRESS_PATTERN.test(String(payerCandidate || ""))
      ? String(payerCandidate).toLowerCase()
      : null;
    const credentialParsed = credential?.challenge?.method === "evm"
      && credential?.challenge?.intent === "charge"
      && Number.isSafeInteger(chainId)
      && chainId > 0
      && /^\d+$/.test(String(request?.amount || ""))
      && EVM_ADDRESS_PATTERN.test(String(request?.currency || ""))
      && EVM_ADDRESS_PATTERN.test(String(request?.recipient || ""))
      && EVM_ADDRESS_PATTERN.test(String(credential?.payload?.to || ""))
      && String(credential.payload.to).toLowerCase() === String(request.recipient).toLowerCase()
      && String(credential?.payload?.value || "") === String(request.amount)
      && Boolean(payer);
    return {
      credentialParsed,
      payer: credentialParsed ? payer : null,
      paymentId: null,
    };
  } catch {
    return { credentialParsed: false, payer: null, paymentId: null };
  }
}

export function decodeResponseSettlement(res) {
  const candidates = [
    ["x402", res.getHeader?.("payment-response") || res.getHeader?.("x-payment-response")],
    ["mpp", res.getHeader?.("payment-receipt")],
  ];
  for (const [protocol, header] of candidates) {
    if (!header || String(header).length > 65_536) continue;
    try {
      const payload = JSON.parse(Buffer.from(String(header).trim(), "base64url").toString("utf8"));
      const successful = protocol === "x402" ? payload?.success === true : payload?.status === "success";
      if (!successful) continue;
      const reference = protocol === "x402"
        ? payload?.transaction || payload?.txHash
        : payload?.reference;
      if (!TRANSACTION_HASH_PATTERN.test(String(reference || ""))) continue;
      const amount = protocol === "x402" ? payload?.amount : payload?.settlement?.amount;
      const currency = protocol === "x402" ? payload?.asset || payload?.currency : payload?.settlement?.currency;
      return {
        protocol,
        reference: String(reference).toLowerCase(),
        amountAtomic: boundedSettlementAmountAtomic(amount),
        network: typeof payload?.network === "string" ? payload.network.slice(0, 100) : null,
        currency: typeof currency === "string" ? currency.slice(0, 200) : null,
      };
    } catch {
      // An unreadable optional response proof must not expose or retain the raw header.
    }
  }
  return null;
}

// Derive a lower-bound cohort from retained writer events and the existing
// network/client pseudonym. A payer key is a different identity namespace.
function summarizeChallengeCohorts(populations, { generatedAtMs, credentialAttemptSinceMs, externalCredentialAttemptCoverage }) {
  const actors = new Map();
  for (const { name, events } of populations) {
    for (const event of events) {
      if (event.kind !== "paid" || event.matched !== true || !isCanonicalActorKey(event.actor)) continue;
      const ts = eventTimestampMs(event);
      if (ts === null || ts > generatedAtMs) continue;
      const result = eventResult(event);
      if (result === "protocol_discovery" || isSemanticUnmatched(event)) continue;

      const actor = actors.get(event.actor) ?? { firstChallenge: Infinity, lastSeen: -Infinity, lastAttempt: -Infinity };
      actor.lastSeen = Math.max(actor.lastSeen, ts);
      if (result === "challenge" && event.paymentPresent === false && ts < actor.firstChallenge) {
        actor.firstChallenge = ts;
        actor.population = name;
      }
      if (name === "external" && event.paymentPresent === true && event.paymentCredentialParsed === true
          && (credentialAttemptSinceMs === null || ts >= credentialAttemptSinceMs)) {
        actor.lastAttempt = Math.max(actor.lastAttempt, ts);
      }
      actors.set(event.actor, actor);
    }
  }

  const cohorts = new Map(populations.map(({ name }) => [name, new Map()]));
  for (const actor of actors.values()) {
    if (!Number.isFinite(actor.firstChallenge)) continue;
    const day = new Date(actor.firstChallenge).toISOString().slice(0, 10);
    const group = cohorts.get(actor.population);
    const cohort = group.get(day) ?? { firstChallengeDay: day, challengedActors: 0, laterDayReturnedActors: 0, attemptedPaymentActors: 0 };
    cohort.challengedActors++;
    if (Math.floor(actor.lastSeen / DAY_MS) > Math.floor(actor.firstChallenge / DAY_MS)) cohort.laterDayReturnedActors++;
    if (actor.lastAttempt >= actor.firstChallenge) cohort.attemptedPaymentActors++;
    group.set(day, cohort);
  }

  return {
    schema: "samedaydesk.retained-challenge-cohorts.v1",
    observedThrough: new Date(generatedAtMs).toISOString(),
    externalCredentialAttemptCoverage: externalCredentialAttemptCoverage ?? COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
    populations: populations.map(({ name, coverage }) => ({
      population: name,
      observationCoverage: coverage ?? COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
      cohorts: [...cohorts.get(name).values()].sort((a, b) => a.firstChallengeDay.localeCompare(b.firstChallengeDay)),
    })),
    boundary: "UTC dates, first unpaid challenge observed in the retained window. The first challenge determines the population. A return is a matched paid-route observation on a later UTC date. Attempts join parseable external payment credentials to the same retained network/client pseudonym at or after its first challenge. Today may be incomplete. Counts are observed lower bounds; earlier challenges, identity drift, key rotation and retained gaps can change cohort membership. Unidentified automation can remain. This is neither person-level retention nor settlement.",
  };
}

export function classifyCommerceResult({ route, kind, matched, paymentPresent, replayed = false, status }) {
  if (!matched) return "unmatched";
  if (kind === "discovery" || kind === "referral") return "discovery";
  if (kind !== "paid") return "request";
  if (status === 402) return "challenge";
  if (status >= 500) return "service_failure";
  if (status >= 400) return "validation_failure";
  if (route === "/mcp" && !paymentPresent && status >= 200 && status < 300) {
    return "protocol_discovery";
  }
  if (replayed && paymentPresent && status >= 200 && status < 300) return "replay_success";
  if (paymentPresent && status >= 200 && status < 300) return "paid_success";
  return "paid_route_response";
}

function eventResult(event) {
  return classifyCommerceResult({
    route: event.route,
    kind: event.kind,
    matched: event.matched,
    paymentPresent: event.paymentPresent,
    replayed: event.replayed,
    status: event.status,
  });
}

function boundedFailureText(value) {
  if (typeof value !== "string") return "";
  return value.slice(0, 1_000).toLowerCase();
}

const PAYMENT_FAILURE_CODE = Object.freeze({
  missingRequiredInput: "missing_required_input",
  extensionMismatch: "extension_mismatch",
  paymentTermsMismatch: "payment_terms_mismatch",
  signatureInvalid: "signature_invalid",
  paymentExpired: "payment_expired",
  paymentReplayRejected: "payment_replay_rejected",
  insufficientFunds: "insufficient_funds",
  paymentServiceUnavailable: "payment_service_unavailable",
  paymentVerificationFailed: "payment_verification_failed",
  requestBindingConflict: "request_binding_conflict",
  applicationValidationFailed: "application_validation_failed",
  unknownFailure: "unknown_failure",
});
const CANONICAL_PAYMENT_FAILURE_CODES = new Set(Object.values(PAYMENT_FAILURE_CODE));
const PAYMENT_FAILURE_EVIDENCE = Object.freeze({
  verifierText: "verifier_text",
  generic402: "generic_402",
  requestShape: "request_shape",
  httpStatus: "http_status",
});
// Reader label only. Historical rows omit paymentFailureEvidence; do not store this value.
export const PAYMENT_FAILURE_EVIDENCE_NOT_RETAINED = "not_retained";
const CANONICAL_PAYMENT_FAILURE_EVIDENCE = new Set(Object.values(PAYMENT_FAILURE_EVIDENCE));
const VERIFIER_TEXT_FAILURE_CODES = new Set([
  PAYMENT_FAILURE_CODE.extensionMismatch,
  PAYMENT_FAILURE_CODE.paymentTermsMismatch,
  PAYMENT_FAILURE_CODE.signatureInvalid,
  PAYMENT_FAILURE_CODE.paymentExpired,
  PAYMENT_FAILURE_CODE.paymentReplayRejected,
  PAYMENT_FAILURE_CODE.insufficientFunds,
  PAYMENT_FAILURE_CODE.paymentServiceUnavailable,
  PAYMENT_FAILURE_CODE.paymentVerificationFailed,
]);
const HTTP_STATUS_FAILURE_CODES = new Set([
  PAYMENT_FAILURE_CODE.paymentServiceUnavailable,
  PAYMENT_FAILURE_CODE.requestBindingConflict,
  PAYMENT_FAILURE_CODE.applicationValidationFailed,
  PAYMENT_FAILURE_CODE.unknownFailure,
]);
const FAILURE_TEXT_TIMEOUT = /temporarily unavailable|timed? out|timeout|connection (?:refused|reset)|(?:facilitator|upstream).*\b5\d\d\b/;

export function paymentFailureEvidenceMatchesCode(evidence, paymentFailureCode) {
  if (evidence === null) return paymentFailureCode === null;
  if (typeof evidence !== "string" || !CANONICAL_PAYMENT_FAILURE_EVIDENCE.has(evidence)) return false;
  if (typeof paymentFailureCode !== "string") return false;
  if (evidence === PAYMENT_FAILURE_EVIDENCE.generic402) {
    return paymentFailureCode === PAYMENT_FAILURE_CODE.paymentVerificationFailed;
  }
  if (evidence === PAYMENT_FAILURE_EVIDENCE.requestShape) {
    return paymentFailureCode === PAYMENT_FAILURE_CODE.missingRequiredInput;
  }
  if (evidence === PAYMENT_FAILURE_EVIDENCE.verifierText) return VERIFIER_TEXT_FAILURE_CODES.has(paymentFailureCode);
  if (evidence === PAYMENT_FAILURE_EVIDENCE.httpStatus) return HTTP_STATUS_FAILURE_CODES.has(paymentFailureCode);
  return false;
}

function storedPaymentFailureEvidenceAccepted(value) {
  if (!hasOwn(value, "paymentFailureEvidence")) return true;
  return paymentFailureEvidenceMatchesCode(value.paymentFailureEvidence, value.paymentFailureCode);
}

export function classifyPaymentFailure({ route, status, queryKeys = [], error = "", problem = null } = {}) {
  const code = Number(status);
  if (!Number.isInteger(code) || code < 400) return { code: null, evidence: null };
  const presentKeys = new Set(Array.isArray(queryKeys) ? queryKeys.filter((key) => typeof key === "string") : []);
  const requiredGroups = REQUIRED_QUERY_KEY_GROUPS_BY_ROUTE.get(String(route || "")) || [];
  if (requiredGroups.some((group) => !group.some((key) => presentKeys.has(key)))) {
    return {
      code: PAYMENT_FAILURE_CODE.missingRequiredInput,
      evidence: PAYMENT_FAILURE_EVIDENCE.requestShape,
    };
  }

  const problemRecord = problem && typeof problem === "object" && !Array.isArray(problem) ? problem : {};
  const text = [error, problemRecord.type, problemRecord.title, problemRecord.detail]
    .map(boundedFailureText)
    .filter(Boolean)
    .join(" ");
  if (/extension.*(?:echo|mismatch)|extension_echo_mismatch/.test(text)) {
    return { code: PAYMENT_FAILURE_CODE.extensionMismatch, evidence: PAYMENT_FAILURE_EVIDENCE.verifierText };
  }
  if (/no matching payment requirements|requirements?.*mismatch|wrong (?:network|asset|amount|recipient|payto)/.test(text)) {
    return { code: PAYMENT_FAILURE_CODE.paymentTermsMismatch, evidence: PAYMENT_FAILURE_EVIDENCE.verifierText };
  }
  if (/signature|authorization.*(?:invalid|mismatch)|invalid.*authorization/.test(text)) {
    return { code: PAYMENT_FAILURE_CODE.signatureInvalid, evidence: PAYMENT_FAILURE_EVIDENCE.verifierText };
  }
  if (/expired|not valid yet/.test(text)) {
    return { code: PAYMENT_FAILURE_CODE.paymentExpired, evidence: PAYMENT_FAILURE_EVIDENCE.verifierText };
  }
  if (/already (?:used|processed)|replay|nonce/.test(text)) {
    return { code: PAYMENT_FAILURE_CODE.paymentReplayRejected, evidence: PAYMENT_FAILURE_EVIDENCE.verifierText };
  }
  if (/insufficient|balance|funds/.test(text)) {
    return { code: PAYMENT_FAILURE_CODE.insufficientFunds, evidence: PAYMENT_FAILURE_EVIDENCE.verifierText };
  }
  const timeoutText = FAILURE_TEXT_TIMEOUT.test(text);
  if (code >= 500 || timeoutText) {
    return {
      code: PAYMENT_FAILURE_CODE.paymentServiceUnavailable,
      evidence: timeoutText ? PAYMENT_FAILURE_EVIDENCE.verifierText : PAYMENT_FAILURE_EVIDENCE.httpStatus,
    };
  }
  if (/verification|verify|invalid payment|invalid credential|paymentpayload.*invalid/.test(text)) {
    return {
      code: PAYMENT_FAILURE_CODE.paymentVerificationFailed,
      evidence: PAYMENT_FAILURE_EVIDENCE.verifierText,
    };
  }
  if (code === 402) {
    return {
      code: PAYMENT_FAILURE_CODE.paymentVerificationFailed,
      evidence: PAYMENT_FAILURE_EVIDENCE.generic402,
    };
  }
  if (/facilitator|upstream/.test(text)) {
    return {
      code: PAYMENT_FAILURE_CODE.paymentServiceUnavailable,
      evidence: PAYMENT_FAILURE_EVIDENCE.verifierText,
    };
  }
  if (code === 409) {
    return { code: PAYMENT_FAILURE_CODE.requestBindingConflict, evidence: PAYMENT_FAILURE_EVIDENCE.httpStatus };
  }
  if (code >= 400 && code < 500) {
    return { code: PAYMENT_FAILURE_CODE.applicationValidationFailed, evidence: PAYMENT_FAILURE_EVIDENCE.httpStatus };
  }
  return { code: PAYMENT_FAILURE_CODE.unknownFailure, evidence: PAYMENT_FAILURE_EVIDENCE.httpStatus };
}

export function classifyPaymentFailureCode(input = {}) {
  return classifyPaymentFailure(input).code;
}

function x402FailureError(res) {
  const encoded = res.getHeader?.("payment-required") || res.getHeader?.("x-payment-required");
  const candidate = Array.isArray(encoded) ? encoded[0] : encoded;
  if (typeof candidate !== "string" || !candidate || candidate.length > 131_072) return "";
  try {
    const decoded = JSON.parse(Buffer.from(candidate, "base64url").toString("utf8"));
    return boundedFailureText(decoded?.error);
  } catch {
    return "";
  }
}

function problemDetails(value) {
  let candidate = value;
  if (typeof value === "string" && value.length <= 16_384) {
    try { candidate = JSON.parse(value); } catch { return null; }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  return {
    type: boundedFailureText(candidate.type),
    title: boundedFailureText(candidate.title),
    detail: boundedFailureText(candidate.detail),
  };
}

export function isSemanticUnmatched(event) {
  return eventResult(event) === "unmatched"
    && String(event?.route || "") !== "/schemas/*"
    && (SEMANTIC_UNMATCHED_ROUTE_PATTERN.test(String(event?.route || ""))
      || MCP_TRANSPORT_PROBE_ROUTES.has(String(event?.route || "")));
}

function emptyCounts() {
  return Object.create(null);
}

function increment(counts, key) {
  counts[key] = (counts[key] || 0) + 1;
}

function summarizePolicyContractFunnels(events) {
  return Object.fromEntries(Object.entries(POLICY_CONTRACT_FUNNELS).map(([name, routes]) => {
    const firstReadByActor = new Map();
    let contractReads = 0;
    for (const event of events) {
      if (event.route !== routes.contractRoute || event.kind !== "discovery" || event.status < 200 || event.status >= 300) continue;
      contractReads += 1;
      const observedAt = Date.parse(event.ts);
      if (!Number.isFinite(observedAt)) continue;
      const prior = firstReadByActor.get(event.actor);
      if (!Number.isFinite(prior) || observedAt < prior) firstReadByActor.set(event.actor, observedAt);
    }
    const challenged = new Set();
    const credentialed = new Set();
    const delivered = new Set();
    for (const event of events) {
      const firstReadAt = firstReadByActor.get(event.actor);
      if (!Number.isFinite(firstReadAt) || event.route !== routes.paidRoute || Date.parse(event.ts) < firstReadAt) continue;
      const result = eventResult(event);
      if (result === "challenge") challenged.add(event.actor);
      if (event.paymentCredentialParsed === true) credentialed.add(event.actor);
      if (result === "paid_success") delivered.add(event.actor);
    }
    return [name, {
      contractRoute: routes.contractRoute,
      paidRoute: routes.paidRoute,
      contractReads,
      contractActors: firstReadByActor.size,
      challengeContinuationActors: challenged.size,
      credentialContinuationActors: credentialed.size,
      paidDeliveryContinuationActors: delivered.size,
    }];
  }));
}

function incrementActorBySource(actorCountsBySource, source, actor) {
  if (!actorCountsBySource.has(source)) actorCountsBySource.set(source, new Map());
  const actors = actorCountsBySource.get(source);
  actors.set(actor, (actors.get(actor) || 0) + 1);
}

function actorCount(actorCountsBySource, source) {
  return actorCountsBySource.get(source)?.size || 0;
}

function repeatActorCount(actorCountsBySource, source) {
  return [...(actorCountsBySource.get(source)?.values() || [])]
    .filter((count) => count > 1).length;
}

function controlledEventSource(event, fallback) {
  return typeof event?.agentDiscoverySource === "string"
    && /^[a-z][a-z0-9-]{1,39}$/.test(event.agentDiscoverySource)
    ? event.agentDiscoverySource
    : fallback;
}

function buildAgentSourceFunnel({
  discoveryEvents,
  credentialAttemptEvents,
  paidSuccessEvents,
  paymentClassByActor,
}) {
  const discoveryBySource = emptyCounts();
  const discoveryActorCountsBySource = new Map();
  const paidRouteBySource = emptyCounts();
  const paidRouteActorCountsBySource = new Map();
  const challengeBySource = emptyCounts();
  const challengeActorCountsBySource = new Map();
  const credentialBySource = emptyCounts();
  const credentialActorCountsBySource = new Map();
  const paidBySource = emptyCounts();
  const paidActorCountsBySource = new Map();
  const independentPaidBySource = emptyCounts();
  const independentPaidActorCountsBySource = new Map();
  const convertedBySource = emptyCounts();
  const convertedActorCountsBySource = new Map();
  const challengeFirstAt = new Map();
  const challengeFirstSource = new Map();

  for (const event of discoveryEvents) {
    const source = controlledEventSource(event, "unattributed-crawler");
    increment(discoveryBySource, source);
    incrementActorBySource(discoveryActorCountsBySource, source, event.actor);
    if (event.kind !== "paid") continue;
    increment(paidRouteBySource, source);
    incrementActorBySource(paidRouteActorCountsBySource, source, event.actor);
    if (eventResult(event) !== "challenge") continue;
    increment(challengeBySource, source);
    incrementActorBySource(challengeActorCountsBySource, source, event.actor);
    const observedAt = Date.parse(event.ts);
    const prior = challengeFirstAt.get(event.actor);
    if (Number.isFinite(observedAt) && (!Number.isFinite(prior) || observedAt < prior)) {
      challengeFirstAt.set(event.actor, observedAt);
      challengeFirstSource.set(event.actor, source);
    }
  }

  for (const event of credentialAttemptEvents) {
    const source = controlledEventSource(event, "direct-or-unattributed");
    const actor = event.paymentActor || event.actor;
    increment(credentialBySource, source);
    incrementActorBySource(credentialActorCountsBySource, source, actor);
  }

  for (const event of paidSuccessEvents) {
    const source = controlledEventSource(event, "direct-or-unattributed");
    const paidActor = event.paymentActor || event.actor;
    const paymentClass = event.paymentActor
      ? paymentClassByActor.get(event.paymentActor) || "unclassified"
      : "unclassified";
    increment(paidBySource, source);
    incrementActorBySource(paidActorCountsBySource, source, paidActor);
    if (paymentClass === "independent") {
      increment(independentPaidBySource, source);
      incrementActorBySource(independentPaidActorCountsBySource, source, paidActor);
    }
    const challengedAt = challengeFirstAt.get(event.actor);
    const challengeSource = challengeFirstSource.get(event.actor);
    const paidAt = Date.parse(event.ts);
    if (Number.isFinite(challengedAt)
      && challengeSource
      && Number.isFinite(paidAt)
      && paidAt >= challengedAt) {
      increment(convertedBySource, challengeSource);
      incrementActorBySource(convertedActorCountsBySource, challengeSource, event.actor);
    }
  }

  const funnel = Object.create(null);
  const sourceKeys = new Set([
    ...Object.keys(discoveryBySource),
    ...Object.keys(paidRouteBySource),
    ...Object.keys(challengeBySource),
    ...Object.keys(credentialBySource),
    ...Object.keys(paidBySource),
    ...Object.keys(independentPaidBySource),
    ...convertedActorCountsBySource.keys(),
  ]);
  for (const source of [...sourceKeys].sort()) {
    const paidRouteObservations = paidRouteBySource[source] || 0;
    const paidRouteActors = actorCount(paidRouteActorCountsBySource, source);
    const challengeObservations = challengeBySource[source] || 0;
    const challengeActors = actorCount(challengeActorCountsBySource, source);
    const challengeConvertedActors = actorCount(convertedActorCountsBySource, source);
    funnel[source] = {
      discoveryObservations: discoveryBySource[source] || 0,
      discoveryActors: actorCount(discoveryActorCountsBySource, source),
      repeatDiscoveryActors: repeatActorCount(discoveryActorCountsBySource, source),
      paidRouteObservations,
      paidRouteActors,
      repeatPaidRouteActors: repeatActorCount(paidRouteActorCountsBySource, source),
      challengeObservations,
      challengeActors,
      repeatChallengeActors: repeatActorCount(challengeActorCountsBySource, source),
      challengeObservationRate: paidRouteObservations
        ? challengeObservations / paidRouteObservations
        : null,
      challengeActorRate: paidRouteActors ? challengeActors / paidRouteActors : null,
      credentialAttemptEvents: credentialBySource[source] || 0,
      credentialAttemptActors: actorCount(credentialActorCountsBySource, source),
      repeatCredentialAttemptActors: repeatActorCount(credentialActorCountsBySource, source),
      challengeConvertedPaidSuccesses: convertedBySource[source] || 0,
      challengeConvertedActors,
      challengeActorConversionRate: challengeActors
        ? challengeConvertedActors / challengeActors
        : null,
      paidSuccesses: paidBySource[source] || 0,
      paidSuccessActors: actorCount(paidActorCountsBySource, source),
      repeatPaidSuccessActors: repeatActorCount(paidActorCountsBySource, source),
      independentPaidSuccesses: independentPaidBySource[source] || 0,
      independentPaidSuccessActors: actorCount(independentPaidActorCountsBySource, source),
    };
  }
  return funnel;
}

function emptyAttemptRead() {
  return {
    events: [],
    mcpTypedEvents: [],
    mcpFunnelRows: [],
    unusableRecordCount: 0,
    unverifiedJournalCutCount: 0,
    mcpTypedUnusableRecordCount: 0,
    filePresent: false,
    unsafe: false,
    oversized: false,
    unstable: false,
    byteLength: 0,
    newestRetainedMs: null,
  };
}

function considerNewest(newest, ms) {
  if (!Number.isFinite(ms)) return newest;
  return newest === null || ms > newest ? ms : newest;
}

function parseAttemptBuffer(buffer, internalToken) {
  const events = [];
  const mcpTypedEvents = [];
  const mcpFunnelRows = [];
  let unusableRecordCount = 0;
  let unverifiedJournalCutCount = 0;
  let mcpTypedUnusableRecordCount = 0;
  let newestRetainedMs = null;
  const contents = buffer.toString("utf8");
  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      // Authenticated capture metadata is not a commerce event or an
      // unusable event. It changes neither public counts nor their identity.
      if (authenticateJournalCut(parsed, internalToken)) {
        newestRetainedMs = considerNewest(newestRetainedMs, Date.parse(parsed.asOf));
        continue;
      }
      if (isJournalCutRecord(parsed)) {
        // Retained metadata may use a retired HMAC generation. Its shape is
        // neither a writer defect nor proof of coverage, time, or authenticity.
        unverifiedJournalCutCount += 1;
        continue;
      }
      if (isCanonicalCommerceEvent(parsed)) {
        events.push(parsed);
        newestRetainedMs = considerNewest(newestRetainedMs, eventTimestampMs(parsed));
        continue;
      }
      if (isCanonicalMcpTypedCommerceEvent(parsed)) {
        mcpTypedEvents.push(parsed);
        newestRetainedMs = considerNewest(newestRetainedMs, eventTimestampMs(parsed));
        continue;
      }
      const funnel = canonicalMcpFunnelRow(parsed);
      if (funnel) {
        mcpFunnelRows.push(funnel);
        newestRetainedMs = considerNewest(newestRetainedMs, Date.parse(funnel.ts));
        continue;
      }
      unusableRecordCount += 1;
      if (declaresMcpTypedSource(parsed)) mcpTypedUnusableRecordCount += 1;
    } catch {
      unusableRecordCount += 1;
    }
  }
  return {
    events,
    mcpTypedEvents,
    mcpFunnelRows,
    unusableRecordCount,
    unverifiedJournalCutCount,
    mcpTypedUnusableRecordCount,
    filePresent: true,
    unsafe: false,
    oversized: false,
    unstable: false,
    byteLength: buffer.length,
    newestRetainedMs,
  };
}

function attemptReadRefusal(byteLength, reason) {
  return {
    ...emptyAttemptRead(),
    filePresent: true,
    unsafe: reason === "unsafe",
    oversized: reason === "oversized",
    unstable: reason === "unstable",
    byteLength,
  };
}

async function ownedAttemptEntry(filePath) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function entryIsUnsafe(entry) {
  return !entry
    || entry.isSymbolicLink()
    || entry.isFIFO()
    || !entry.isFile()
    || entry.nlink !== 1
    || entry.uid !== process.getuid();
}

// Bounded, non-following read of one admitted segment. Oversized, unstable,
// or unsafe files are not parsed and do not become a complete window.
async function readOwnedAttemptSegment(filePath, internalToken, readCapBytes) {
  const entry = await ownedAttemptEntry(filePath);
  if (!entry) return emptyAttemptRead();
  if (entryIsUnsafe(entry)) return attemptReadRefusal(entry.size, "unsafe");
  if (entry.size > readCapBytes) return attemptReadRefusal(entry.size, "oversized");
  let handle;
  try {
    handle = await open(
      filePath,
      journalFs.O_RDONLY | journalFs.O_NOFOLLOW | journalFs.O_NONBLOCK,
    );
    const current = await handle.stat();
    if (entryIsUnsafe(current) || current.ino !== entry.ino || current.size > readCapBytes) {
      return attemptReadRefusal(current.size, current.size > readCapBytes ? "oversized" : "unsafe");
    }
    const buffer = Buffer.alloc(current.size);
    let used = 0;
    while (used < buffer.length) {
      const read = await handle.read(buffer, used, buffer.length - used, used);
      if (!read.bytesRead) break;
      used += read.bytesRead;
    }
    const after = await handle.stat();
    if (used !== current.size || after.size !== current.size || after.ino !== current.ino) {
      return attemptReadRefusal(after.size, "unstable");
    }
    return parseAttemptBuffer(buffer.subarray(0, used), internalToken);
  } catch (error) {
    if (error?.code === "ENOENT") return emptyAttemptRead();
    if (error?.code === "ELOOP" || error?.code === "EAGAIN") return attemptReadRefusal(entry.size, "unsafe");
    throw error;
  } finally {
    await handle?.close();
  }
}

function mergeAttemptReads(reads) {
  return {
    events: reads.flatMap((read) => read.events),
    mcpTypedEvents: reads.flatMap((read) => read.mcpTypedEvents),
    unusableRecordCount: reads.reduce((sum, read) => sum + read.unusableRecordCount, 0),
    mcpTypedUnusableRecordCount: reads.reduce((sum, read) => sum + read.mcpTypedUnusableRecordCount, 0),
    filePresent: reads.some((read) => read.filePresent),
  };
}

export const COMMERCE_COVERAGE_COMPLETE = "complete";
export const COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW = "unknown_for_full_window";
export const COMMERCE_INTEGRITY_OK = "ok";
export const COMMERCE_INTEGRITY_UNUSABLE_RECORDS = "unusable_records_present";
export const COMMERCE_INTEGRITY_SOURCE_LOCAL_DRIFT = "source_local_integrity_drift";
const DAY_MS = 86_400_000;

const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CANONICAL_EVENT_ORIGIN_CLASSES = new Set([
  "internal",
  "scanner",
  "owner_monitor",
  "external",
  "crawler",
]);
const CANONICAL_EVENT_KINDS = new Set(["discovery", "referral", "paid", "free", "unmatched", "excluded"]);
const CANONICAL_PAYMENT_PROTOCOLS = new Set(["x402", "mpp"]);
const CANONICAL_REQUEST_CONSTRUCTION = new Set([
  "undeclared",
  "not_measured",
  "constructed",
  "missing_required_input",
]);

function canonicalIsoTimestampMs(value) {
  if (typeof value !== "string" || value.length !== 24 || !ISO_UTC_TIMESTAMP.test(value)) return null;
  const parsed = new Date(value);
  const ms = parsed.getTime();
  if (!Number.isFinite(ms)) return null;
  if (parsed.toISOString() !== value) return null;
  return ms;
}

function eventTimestampMs(event) {
  return canonicalIsoTimestampMs(event?.ts);
}

function isBoundedString(value, maxLength) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isBoundedNullableString(value, maxLength) {
  return value === null || (typeof value === "string" && value.length <= maxLength);
}

function isCanonicalClassifierRoute(route, kind, matched) {
  if (typeof route !== "string" || route.length === 0 || route.length > CLASSIFIER_ROUTE_MAX_LENGTH) {
    return false;
  }
  if (CANONICAL_CLASSIFIER_ROUTES.has(route)) {
    const meta = CANONICAL_ROUTE_METADATA.get(route);
    return Boolean(meta) && meta.kind === kind && meta.matched === matched;
  }
  return CLASSIFIER_UNMATCHED_ROUTE_FORM.test(route)
    && kind === "unmatched"
    && matched === false;
}

function isCanonicalHttpMethod(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= WRITER_HTTP_METHOD_MAX_LENGTH
    && /^[A-Z][A-Z0-9-]*$/.test(value);
}

function isCanonicalQueryKeyName(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= WRITER_QUERY_KEY_MAX_LENGTH;
}

function isCanonicalQueryKeys(value) {
  if (!Array.isArray(value) || value.length > WRITER_QUERY_KEY_LIMIT) return false;
  const seen = new Set();
  for (const key of value) {
    if (!isCanonicalQueryKeyName(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function normalizeQueryKeyNames(query) {
  const accepted = [];
  const seen = new Set();
  const source = query && typeof query === "object" ? query : {};
  for (const name of Object.keys(source)) {
    if (!isCanonicalQueryKeyName(name)) continue;
    // The reader rebuilds each stored name as true. Keep a name only when the
    // classifier's presence predicate accepts the runtime value, and do not
    // store that value.
    if (!isDiscoveryQueryValuePresent(source[name])) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    accepted.push(name);
  }
  accepted.sort();
  return accepted.slice(0, WRITER_QUERY_KEY_LIMIT);
}

function isCanonicalProtocolList(value) {
  if (!Array.isArray(value) || value.length > CANONICAL_PAYMENT_PROTOCOLS.size) return false;
  const seen = new Set();
  for (const item of value) {
    if (!CANONICAL_PAYMENT_PROTOCOLS.has(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function isCanonicalEventId(value) {
  return typeof value === "string"
    && value.length === WRITER_EVENT_ID_MAX_LENGTH
    && WRITER_EVENT_ID_PATTERN.test(value);
}

function isCanonicalActorKey(value) {
  return typeof value === "string"
    && value.length === WRITER_ACTOR_KEY_MAX_LENGTH
    && WRITER_ACTOR_KEY_PATTERN.test(value);
}

function isNullableCanonicalActorKey(value) {
  return value === null || isCanonicalActorKey(value);
}

function isCanonicalSettlementReference(value) {
  return value === null || TRANSACTION_HASH_PATTERN.test(value);
}

function isCanonicalSettlementAmount(value) {
  return value === null || (
    typeof value === "string"
    && value.length > 0
    && value.length <= WRITER_SETTLEMENT_AMOUNT_MAX_LENGTH
    && /^\d+$/.test(value)
  );
}

function boundedSettlementAmountAtomic(amount) {
  const text = String(amount ?? "");
  return /^\d+$/.test(text) && text.length <= WRITER_SETTLEMENT_AMOUNT_MAX_LENGTH
    ? text
    : null;
}

function isCanonicalPaymentFailureCode(value, { paymentPresent, status }) {
  if (!paymentPresent) return value === null;
  if (!Number.isInteger(status) || status < 400) return value === null;
  return CANONICAL_PAYMENT_FAILURE_CODES.has(value);
}

function isWriterMeasuredPaidGet(value) {
  return value.kind === "paid" && value.matched === true && value.method === "GET";
}

function isCanonicalRequestConstructionFields(value) {
  if (!CANONICAL_REQUEST_CONSTRUCTION.has(value.requestConstruction)) return false;
  const count = value.requestConstructionRequiredKeyCount;
  if (
    !Number.isInteger(count)
    || count < 0
    || count > WRITER_QUERY_KEY_LIMIT
    || !Number.isSafeInteger(count)
  ) {
    return false;
  }
  if (value.requestConstruction === "not_measured") return count === 0;
  if (isWriterMeasuredPaidExtractBatchPost(value)) {
    return count === EXTRACT_BATCH_REQUIRED_BODY_KEY_COUNT
      && (
        value.requestConstruction === "constructed"
        || value.requestConstruction === "missing_required_input"
      );
  }
  if (!isWriterMeasuredPaidGet(value)) return false;
  const derived = classifyDiscoveryRequestConstruction(
    `GET ${value.route}`,
    Object.fromEntries(value.queryKeys.map((key) => [key, true])),
  );
  if (value.requestConstruction === "constructed") {
    return count === derived.requiredKeyCount
      && (
        derived.status === "constructed"
        || (
          derived.status === "missing_required_input"
          && value.queryKeys.length === WRITER_QUERY_KEY_LIMIT
        )
      );
  }
  return value.requestConstruction === derived.status && count === derived.requiredKeyCount;
}

function isCanonicalOriginCrossFields(value) {
  if (value.originClass === "crawler") {
    return value.agentDiscoverySource !== null && value.paymentPresent === false;
  }
  if (value.originClass === "external") {
    return value.paymentPresent === true || value.agentDiscoverySource === null;
  }
  return true;
}

function isCanonicalPaymentCrossFields(value) {
  if (typeof value.paymentPresent !== "boolean" || typeof value.paymentCredentialParsed !== "boolean") {
    return false;
  }
  if (value.paymentPresent) {
    if (!CANONICAL_PAYMENT_PROTOCOLS.has(value.paymentProtocol)) return false;
  } else if (
    value.paymentProtocol !== null
    || value.paymentCredentialParsed !== false
    || value.paymentActor !== null
    || value.paymentIdentifier !== null
  ) {
    return false;
  }
  if (!isNullableCanonicalActorKey(value.paymentActor) || !isNullableCanonicalActorKey(value.paymentIdentifier)) {
    return false;
  }
  if (value.paymentCredentialParsed) {
    if (value.paymentPresent !== true || !isCanonicalActorKey(value.paymentActor)) return false;
  } else if (value.paymentActor !== null || value.paymentIdentifier !== null) {
    return false;
  }
  if (value.paymentIdentifier !== null) {
    return value.paymentPresent === true
      && value.paymentProtocol === "x402"
      && value.paymentCredentialParsed === true
      && isCanonicalActorKey(value.paymentActor);
  }
  return true;
}

// These counts come from the retained journal, not from a process-local counter.
// Registration and a lack of observed writer failure cannot establish capture
// continuity for that journal, even when the shared journal window is complete.
function retainedOutcomeCoverage(captureStartedAt, writerHealthy, requestedWindowCoverage) {
  return {
    countScope: "retained_journal_rows_in_requested_window",
    coverage: COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
    requestedWindowComplete: false,
    retainedWindowCoverage: requestedWindowCoverage,
    retainedObservationContinuity: "unknown",
    currentCapture: {
      startedAt: captureStartedAt,
      coverage: captureStartedAt && writerHealthy ? "prospective_process_only" : "unmeasured",
      journalStatus: writerHealthy ? "no_failure_observed" : "failure_observed",
    },
  };
}

function summarizePageChangeRefusals(rows) {
  const external = { known: 0, unknown: 0, byReason: {} };
  const populations = {};
  for (const row of rows) {
    const outcome = row.pageChangeOutcome?.outcome;
    if (outcome !== "refused" && outcome !== "failed" && outcome !== "aborted") continue;
    const refusal = normalizePageChangeRefusal(outcome, row.pageChangeRefusal, row.pageChangeOutcome?.transport);
    const bucket = populations[row.originClass] ||= { known: 0, unknown: 0, byReason: {} };
    if (refusal) {
      const key = `${refusal.stage}.${refusal.reason}`;
      bucket.known += 1;
      increment(bucket.byReason, key);
      if (row.originClass === "external") {
        external.known += 1;
        increment(external.byReason, key);
      }
    } else {
      bucket.unknown += 1;
      if (row.originClass === "external") external.unknown += 1;
    }
  }
  return {
    schemaVersion: PAGE_CHANGE_REFUSAL_SCHEMA,
    scope: "eligible_refused_failed_aborted_rows",
    external,
    populations,
    policy: PAGE_CHANGE_REFUSAL_POLICY,
  };
}

function summarizeFreePageChange(events, { capture, writerHealthy, requestedWindowCoverage, externalCutoffMs, generatedAtMs }) {
  events = events.filter(event => eventTimestampMs(event) <= generatedAtMs
    && (event.originClass !== "external" || eventTimestampMs(event) >= externalCutoffMs));
  const transports = {};
  for (const transport of ["http", "mcp"]) {
    const rows = events.filter(event => event.pageChangeOutcome?.transport === transport);
    const external = rows.filter(event => event.originClass === "external");
    const byOutcome = Object.fromEntries([...PAGE_CHANGE_OUTCOMES].map(outcome => [outcome, 0]));
    const populations = {};
    for (const row of rows) {
      populations[row.originClass] ||= Object.fromEntries([...PAGE_CHANGE_OUTCOMES].map(outcome => [outcome, 0]));
      populations[row.originClass][row.pageChangeOutcome.outcome]++;
    }
    for (const row of external) byOutcome[row.pageChangeOutcome.outcome]++;
    transports[transport] = {
      captureVersion: capture.has(transport) ? 1 : null,
      captureStartedAt: capture.get(transport) || null,
      scope: transport === "http" ? "enabled_route_posts" : "parsed_page_change_tools_call",
      ...retainedOutcomeCoverage(capture.get(transport) || null, writerHealthy, requestedWindowCoverage),
      observations: external.length, byOutcome, populations,
      refusals: summarizePageChangeRefusals(rows),
    };
  }
  const profileTransport = "page-change-mcp";
  const profileRows = events.filter(event => event.pageChangeOutcome?.transport === profileTransport);
  const profileExternal = profileRows.filter(event => event.originClass === "external");
  const profileByOutcome = Object.fromEntries([...PAGE_CHANGE_OUTCOMES].map(outcome => [outcome, 0]));
  const profilePopulations = {};
  for (const row of profileRows) {
    profilePopulations[row.originClass] ||= Object.fromEntries([...PAGE_CHANGE_OUTCOMES].map(outcome => [outcome, 0]));
    profilePopulations[row.originClass][row.pageChangeOutcome.outcome]++;
  }
  for (const row of profileExternal) profileByOutcome[row.pageChangeOutcome.outcome]++;
  return {
    schemaVersion: "samedaydesk.free-page-change-outcomes.v2", transports,
    profiles: {
      "/mcp/page-change": {
        captureVersion: capture.has(profileTransport) ? 1 : null,
        captureStartedAt: capture.get(profileTransport) || null,
        scope: "mounted_page_change_mcp_posts",
        ...retainedOutcomeCoverage(capture.get(profileTransport) || null, writerHealthy, requestedWindowCoverage),
        observations: profileExternal.length, byOutcome: profileByOutcome, populations: profilePopulations,
        refusals: summarizePageChangeRefusals(profileRows),
      },
    },
    unknownOutcomeObservations: events.filter(event => event.route === "/recipes/page-change" && event.kind === "free" && !hasOwn(event, "pageChangeOutcome")).length,
    historicalUse: "unknown", usefulness: "unknown", callerIdentity: "unknown",
    refusalSchemaVersion: PAGE_CHANGE_REFUSAL_SCHEMA,
    policy: "Retained invocation outcomes, not usefulness, independent customers or revenue. Counts include eligible retained rows within the requested window and population cutoffs, which may predate captureStartedAt. Outcome continuity is unknown; retainedWindowCoverage describes the shared journal only. currentCapture describes this process's transport registration and observed journal failure, not historical uptime. External counts exclude known internal, owner-monitor, crawler and scanner populations, which remain separate. Restarts, parser failures before MCP tool selection, missing metadata and lost journal history are not backfilled. Repeated calls are separate invocations, without caller joins or retry deduplication. Completed comparisons describe supplied artifacts only. The /mcp/page-change profile is counted on its own route and is not added to the /mcp transport. Coarse refusal stage and reason labels live only in the additive refusals object. They do not change outcome counts, and they are not intent, usefulness, people, conversion, or revenue.",
  };
}

export function commerceOriginClass(req, internalToken, agentDiscoverySource, paymentPresent) {
  const headers = req?.headers || {};
  if (safeEqual(headerValue(headers, "x-samedaydesk-internal"), internalToken)) return "internal";
  if (EXPLOIT_PROBE_PATH_PATTERN.test(req.path || req.url || "")) return "scanner";
  if (OWNER_MONITOR_USER_AGENT_PATTERN.test(headerValue(headers, "user-agent"))) return "owner_monitor";
  if (paymentPresent) return "external";
  return agentDiscoverySource ? "crawler" : "external";
}

const PAGE_CHANGE_OUTCOMES = new Set(["changed", "unchanged", "reordered", "partial", "unavailable", "refused", "failed", "aborted"]);
const TRIAL_OUTCOMES = new Set(["admitted", "completed", "partial", "refused", "failed", "unknown_response"]);

function acceptsTrialOutcome(event) {
  if (!hasOwn(event, "extractionTrialOutcome")) return event.route !== "/trial/extract";
  if (hasOwn(event, "extractionTrialTransport") && !normalizeExtractionTrialTransport(event.extractionTrialTransport)) return false;
  const value = event.extractionTrialOutcome;
  const transport = normalizeExtractionTrialTransport(event.extractionTrialTransport);
  // MCP tool refusals are JSON-RPC results on HTTP 200. HTTP and unlabeled rows stay status >= 400.
  const refusedOk = value?.outcome !== "refused" || (transport === "mcp"
    ? (event.status === 200 || event.status >= 400)
    : event.status >= 400);
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === "outcome,v" && value.v === 1
    && TRIAL_OUTCOMES.has(value.outcome) && event.route === "/trial/extract"
    && event.kind === "free" && event.matched === true && event.paymentPresent === false
    && event.replayed === false && event.settlementReference === null
    && event.queryKeys?.length === 0 && event.protocolsOffered?.length === 0
    && event.requestConstruction === "not_measured"
    && (value.outcome === "refused" || event.method === "POST")
    && (!["admitted", "completed", "partial", "failed"].includes(value.outcome) || event.status === 200)
    && refusedOk;
}

function summarizeExtractionTrial(events, { captureStartedAt, writerHealthy, requestedWindowCoverage, externalCutoffMs, generatedAtMs }) {
  const populations = {};
  const diagnostics = {};
  const operations = {};
  const transports = {};
  const sources = {};
  const rows = events.filter(event => event.extractionTrialOutcome && eventTimestampMs(event) <= generatedAtMs
    && (event.originClass !== "external" || eventTimestampMs(event) >= externalCutoffMs));
  for (const event of rows) {
    const label = event.originClass === "external" ? "unattributed" : event.originClass;
    populations[label] ||= Object.fromEntries([...TRIAL_OUTCOMES].map(key => [key, 0]));
    populations[label][event.extractionTrialOutcome.outcome]++;
    const outcome = event.extractionTrialOutcome.outcome;
    operations[label] ||= {};
    const operation = normalizeExtractionTrialOperation(event.extractionTrialOperation) || "unknown";
    operations[label][operation] ||= Object.fromEntries([...TRIAL_OUTCOMES].map(key => [key, 0]));
    operations[label][operation][outcome]++;
    const transport = normalizeExtractionTrialTransport(event.extractionTrialTransport) || "unknown";
    transports[label] ||= {};
    transports[label][transport] ||= Object.fromEntries([...TRIAL_OUTCOMES].map(key => [key, 0]));
    transports[label][transport][outcome]++;
    sources[label] ||= {};
    const sourceCounts = sources[label][operation] ||= { declared: {}, observed: {} };
    // The canonical split reader validates relationships, not just labels.
    // A missing/corrupt optional split never erases a valid technical phase.
    const split = eventDiscoverySplitForSnapshot(event);
    for (const dimension of ["declared", "observed"]) {
      const source = (split.ok && split[dimension]) || "unknown";
      sourceCounts[dimension][source] ||= Object.fromEntries([...TRIAL_OUTCOMES].map(key => [key, 0]));
      sourceCounts[dimension][source][outcome]++;
    }
    if (!["failed", "refused", "unknown_response"].includes(outcome)) continue;
    diagnostics[label] ||= {};
    const counts = diagnostics[label][outcome] ||= { known: 0, unknown: 0, byReason: {} };
    // Optional reason corruption never erases a valid pre-existing phase. Old
    // reasonless rows and unknown responses remain explicitly undiagnosed.
    const reason = normalizeExtractionTrialReason(outcome, event.extractionTrialReason);
    if (reason) {
      counts.known++;
      increment(counts.byReason, `${reason.family}.${reason.code}`);
    } else counts.unknown++;
  }
  return {
    schemaVersion: "samedaydesk.extraction-trial-outcomes.v2", populations,
    operations: {
      populations: operations,
      policy: "Allowlisted mount-supplied operation on the same eligible phase rows. Missing or malformed labels stay unknown; no historical inference or caller join.",
    },
    transports: {
      populations: transports,
      policy: "Allowlisted mount-supplied transport on the same eligible phase rows. Missing or malformed labels stay unknown. http and mcp name the calling protocol only. This view overlaps operation and population totals and must not be added to them. It is not caller identity, usefulness, or payment.",
    },
    sources: {
      schemaVersion: "samedaydesk.extraction-trial-sources.v1",
      populations: sources,
      policy: "Declared and observed source phase counts use the same eligible retained rows, population cutoffs and operation labels as the trial totals. The two views overlap and must not be added. Missing, null or malformed source splits remain unknown; a null declaration does not prove absence, including historical rows whose producer did not capture declarations. No collapsed-source inference or historical backfill. New allowlisted declarations can prospectively classify anonymous requests as crawler, after internal and owner-monitor priority. Declarations and user-agent labels are unverified self-reports, not identity, authentication, requests, unique agents, usefulness, conversion, customers, payment or revenue attribution.",
    },
    diagnostics: {
      schemaVersion: "samedaydesk.extraction-trial-reasons.v1",
      scope: "eligible_failed_refused_unknown_response_rows", populations: diagnostics,
      policy: "Finite technical reasons from the same retained rows and filters. Missing, malformed or incompatible reasons and unknown responses count as unknown. No historical inference, backfill or caller join.",
    },
    captureStartedAt, scope: "actual_mounted_route_all_methods_including_parser_refusals",
    ...retainedOutcomeCoverage(captureStartedAt, writerHealthy, requestedWindowCoverage),
    usefulness: "unknown", independentUse: "unknown", laterPaidChoice: "unknown",
    policy: "Technical observations only. Counts include eligible retained rows within the requested window and population cutoffs, which may predate captureStartedAt. Outcome continuity is unknown; retainedWindowCoverage describes the shared journal only. currentCapture describes this process's mounted capture and observed journal failure, not historical uptime. Admitted and terminal phases are separate counts, without caller joins. Unattributed is not independent. Owner/test and crawler populations remain separate. Capture begins at mount and never backfills coverage across restarts. Unknown response never authorizes automatic retry. No URL, content, arbitrary source or caller identifier is retained by this producer.",
  };
}

function pageChangeRouteForTransport(transport) {
  if (transport === "http") return "/recipes/page-change";
  if (transport === "mcp") return "/mcp";
  if (transport === "page-change-mcp") return "/mcp/page-change";
  return null;
}

function acceptsPageChangeOutcome(event) {
  if (!hasOwn(event, "pageChangeOutcome")) return event.kind !== "free" || event.route === "/recipes/page-change" || (event.route === "/trial/extract" && hasOwn(event, "extractionTrialOutcome"));
  const metadata = event.pageChangeOutcome;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
    || Object.keys(metadata).sort().join(",") !== "outcome,transport,v"
    || metadata.v !== 1 || !PAGE_CHANGE_OUTCOMES.has(metadata.outcome)) return false;
  const expectedRoute = pageChangeRouteForTransport(metadata.transport);
  if (!expectedRoute || event.route !== expectedRoute
    || event.kind !== "free" || event.method !== "POST" || event.matched !== true
    || event.paymentPresent !== false || event.replayed !== false
    || event.settlementReference !== null || event.protocolsOffered?.length !== 0
    || event.queryKeys?.length !== 0 || event.requestConstruction !== "not_measured") return false;
  const reportOutcome = ["changed", "unchanged", "reordered", "partial", "unavailable"].includes(metadata.outcome);
  if (reportOutcome && event.status !== 200) return false;
  if (metadata.transport === "http" && metadata.outcome === "refused"
    && !((event.status >= 400 && event.status < 500) || event.status === 503)) return false;
  if (metadata.transport === "http" && metadata.outcome === "failed" && event.status < 400) return false;
  if (metadata.transport === "page-change-mcp" && metadata.outcome === "refused"
    && !(event.status === 200 || (event.status >= 400 && event.status < 500) || event.status === 503)) return false;
  if (metadata.transport === "page-change-mcp" && metadata.outcome === "failed"
    && !(event.status === 200 || event.status >= 400)) return false;
  return true;
}

function isCanonicalCommerceEvent(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.v !== 3) return false;
  if (eventTimestampMs(value) === null) return false;
  if (!isCanonicalEventId(value.id) || !isCanonicalActorKey(value.actor)) return false;
  if (hasOwn(value, "actorEpoch") && !isCanonicalActorKey(value.actorEpoch)) return false;
  if (!CANONICAL_EVENT_ORIGIN_CLASSES.has(value.originClass)) return false;
  if (value.agentDiscoverySource !== null && !CANONICAL_AGENT_DISCOVERY_SOURCES.has(value.agentDiscoverySource)) {
    return false;
  }
  if (!isCanonicalHttpMethod(value.method)) return false;
  if (!CANONICAL_EVENT_KINDS.has(value.kind) || typeof value.matched !== "boolean") return false;
  const freeMcp = value.kind === "free" && value.route === "/mcp" && hasOwn(value, "pageChangeOutcome");
  const freePageChangeProfile = value.kind === "free" && value.route === "/mcp/page-change" && hasOwn(value, "pageChangeOutcome");
  if (!freeMcp && !freePageChangeProfile && !isCanonicalClassifierRoute(value.route, value.kind, value.matched)) return false;
  if (!acceptsPageChangeOutcome(value)) return false;
  if (!acceptsTrialOutcome(value)) return false;
  if (!isCanonicalQueryKeys(value.queryKeys)) return false;
  if (!isCanonicalRequestConstructionFields(value)) return false;
  if (!isCanonicalPaymentCrossFields(value)) return false;
  if (!isCanonicalOriginCrossFields(value)) return false;
  if (!Number.isInteger(value.status) || value.status < 100 || value.status > 999) return false;
  if (!isCanonicalPaymentFailureCode(value.paymentFailureCode, {
    paymentPresent: value.paymentPresent,
    status: value.status,
  })) {
    return false;
  }
  if (!storedPaymentFailureEvidenceAccepted(value)) return false;
  // Old v3 rows remain readable. A present unknown or crossed code is corrupt,
  // rather than a historical reason to infer or a known code to count.
  if (hasOwn(value, "extractBatchInputRefusalCode")
    && value.extractBatchInputRefusalCode !== null
    && !acceptsExtractBatchInputRefusalCode(value, value.extractBatchInputRefusalCode)) return false;
  if (hasOwn(value, "extractBatchInputRefusalShape")
    && value.extractBatchInputRefusalShape !== null
    && !acceptsExtractBatchInputRefusalShape(value, value.extractBatchInputRefusalShape)) return false;
  if (!isCanonicalProtocolList(value.protocolsOffered)) return false;
  if (typeof value.replayed !== "boolean") return false;
  if (!isCanonicalSettlementReference(value.settlementReference)) return false;
  if (!isCanonicalSettlementAmount(value.settlementAmountAtomic)) return false;
  if (!isBoundedNullableString(value.settlementNetwork, WRITER_SETTLEMENT_NETWORK_MAX_LENGTH)) return false;
  if (!isBoundedNullableString(value.settlementCurrency, WRITER_SETTLEMENT_CURRENCY_MAX_LENGTH)) return false;
  if (
    value.settlementReference === null
    && (
      value.settlementAmountAtomic !== null
      || value.settlementNetwork !== null
      || value.settlementCurrency !== null
    )
  ) {
    return false;
  }
  if (!isBoundedString(value.result, 32)) return false;
  if (!Number.isInteger(value.durationMs) || value.durationMs < 0) return false;
  // Optional learning metadata must not change core event validity or aggregates.
  // Its own reader validates it before retaining any source attribution.
  return value.result === eventResult(value);
}

export function paidHttpWalletBinding(event) {
  if (!isCanonicalCommerceEvent(event) || event.result !== "paid_success" || event.replayed
    || !event.settlementReference || !isCanonicalActorKey(event.paymentActor)
    || !isCanonicalActorKey(event.actorEpoch)) return null;
  return { epoch: event.actorEpoch, payer: event.paymentActor };
}

function hasOwn(value, key) {
  return value != null && Object.prototype.hasOwnProperty.call(value, key);
}

function canonicalDiscoverySourceLabel(value, allowlist) {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  if (value.length < 2 || value.length > SOURCE_LABEL_MAX_LENGTH) return undefined;
  if (!SOURCE_LABEL_PATTERN.test(value)) return undefined;
  if (!allowlist.has(value)) return undefined;
  return value;
}

const CANONICAL_COMMERCE_RESULTS = new Set([
  "unmatched",
  "discovery",
  "request",
  "challenge",
  "service_failure",
  "validation_failure",
  "protocol_discovery",
  "replay_success",
  "paid_success",
  "paid_route_response",
]);
const ORIGIN_VERIFICATION_BY_CLASS = Object.freeze({
  internal: "verified_internal_token",
  // The caller controls its UA. Only the writer's token match proves authority.
  owner_monitor: "unverified",
  scanner: "unverified",
  crawler: "unverified",
  external: "unverified",
});

export const SETTLEMENT_SOURCE_DELIVERY_ATTRIBUTION_SCHEMA =
  "samedaydesk.settlement-source-delivery-attribution.v1";
export const SETTLEMENT_SOURCE_DELIVERY_SUMMARY_SCHEMA =
  "samedaydesk.settlement-source-delivery-summary.v1";
export const SETTLEMENT_SOURCE_DELIVERY_MAX_BYTES = 2048;
const SETTLEMENT_SOURCE_DELIVERY_KEYS = Object.freeze([
  "buyerValidOutput",
  "collapsedDiscoverySource",
  "customerDemand",
  "declaredDiscoverySource",
  "deliveryValidation",
  "deliveryValidationAuthority",
  "discoverySourceKind",
  "discoverySourceVerification",
  "observedDiscoverySource",
  "originClass",
  "originVerification",
  "repeatDemand",
  "responseResult",
  "responseStatus",
  "schemaVersion",
]);

function freezeExactSourceDeliverySnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const keys = Object.keys(snapshot).sort();
  if (
    keys.length !== SETTLEMENT_SOURCE_DELIVERY_KEYS.length
    || keys.some((key, index) => key !== SETTLEMENT_SOURCE_DELIVERY_KEYS[index])
  ) {
    return null;
  }
  if (snapshot.schemaVersion !== SETTLEMENT_SOURCE_DELIVERY_ATTRIBUTION_SCHEMA) return null;
  if (snapshot.buyerValidOutput !== "unknown") return null;
  if (snapshot.customerDemand !== "unknown" || snapshot.repeatDemand !== "unknown") return null;
  if (snapshot.deliveryValidation !== "not_checked" && snapshot.deliveryValidation !== "unknown") {
    return null;
  }
  if (snapshot.deliveryValidationAuthority !== "none") return null;
  const originClass = snapshot.originClass === "unknown"
    || CANONICAL_EVENT_ORIGIN_CLASSES.has(snapshot.originClass)
    ? snapshot.originClass
    : null;
  if (originClass === null) return null;
  const expectedOriginVerification = originClass === "unknown"
    ? "unknown"
    : ORIGIN_VERIFICATION_BY_CLASS[originClass];
  if (snapshot.originVerification !== expectedOriginVerification) return null;
  if (!LEDGER_DISCOVERY_SOURCE_KINDS.has(snapshot.discoverySourceKind)) return null;
  if (
    snapshot.discoverySourceVerification !== "unverified"
    && snapshot.discoverySourceVerification !== "unknown"
  ) {
    return null;
  }
  if (snapshot.declaredDiscoverySource !== null
    && canonicalDiscoverySourceLabel(snapshot.declaredDiscoverySource, DECLARED_DISCOVERY_SOURCE_LABELS) !== snapshot.declaredDiscoverySource) {
    return null;
  }
  if (snapshot.observedDiscoverySource !== null
    && canonicalDiscoverySourceLabel(snapshot.observedDiscoverySource, OBSERVED_DISCOVERY_SOURCE_LABELS) !== snapshot.observedDiscoverySource) {
    return null;
  }
  if (snapshot.collapsedDiscoverySource !== null
    && canonicalDiscoverySourceLabel(snapshot.collapsedDiscoverySource, CANONICAL_AGENT_DISCOVERY_SOURCES) !== snapshot.collapsedDiscoverySource) {
    return null;
  }
  // Reuse the source relationship validator instead of accepting individually
  // allowlisted but contradictory fields from an optional stored snapshot.
  if (snapshot.discoverySourceKind === "unknown") {
    if (snapshot.declaredDiscoverySource !== null || snapshot.observedDiscoverySource !== null
      || snapshot.discoverySourceVerification !== "unknown") return null;
  } else {
    const split = eventDiscoverySplitForSnapshot({
      declaredAgentDiscoverySource: snapshot.declaredDiscoverySource,
      observedAgentDiscoverySource: snapshot.observedDiscoverySource,
      discoverySourceKind: snapshot.discoverySourceKind,
      agentDiscoverySource: snapshot.collapsedDiscoverySource,
    });
    if (!split.ok || snapshot.discoverySourceVerification !== split.verification) return null;
  }
  if (snapshot.responseStatus !== null
    && (!Number.isInteger(snapshot.responseStatus) || snapshot.responseStatus < 100 || snapshot.responseStatus > 999)) {
    return null;
  }
  if (snapshot.responseResult !== null
    && (
      typeof snapshot.responseResult !== "string"
      || snapshot.responseResult.length === 0
      || snapshot.responseResult.length > 32
      || !CANONICAL_COMMERCE_RESULTS.has(snapshot.responseResult)
    )) {
    return null;
  }
  try {
    const encoded = JSON.stringify(snapshot);
    if (typeof encoded !== "string" || encoded.length > SETTLEMENT_SOURCE_DELIVERY_MAX_BYTES) {
      return null;
    }
  } catch {
    return null;
  }
  return Object.freeze(snapshot);
}

function eventDiscoverySplitForSnapshot(event) {
  const hasDeclared = hasOwn(event, "declaredAgentDiscoverySource");
  const hasObserved = hasOwn(event, "observedAgentDiscoverySource");
  const hasKind = hasOwn(event, "discoverySourceKind");
  if (!hasDeclared && !hasObserved && !hasKind) {
    const collapsed = event?.agentDiscoverySource == null
      ? null
      : canonicalDiscoverySourceLabel(event.agentDiscoverySource, CANONICAL_AGENT_DISCOVERY_SOURCES);
    return {
      ok: true,
      declared: null,
      observed: null,
      kind: "unknown",
      collapsed: collapsed === undefined ? null : collapsed,
      verification: "unknown",
    };
  }
  if (!hasDeclared || !hasObserved || !hasKind) return { ok: false };
  const declared = canonicalDiscoverySourceLabel(
    event.declaredAgentDiscoverySource,
    DECLARED_DISCOVERY_SOURCE_LABELS,
  );
  const observed = canonicalDiscoverySourceLabel(
    event.observedAgentDiscoverySource,
    OBSERVED_DISCOVERY_SOURCE_LABELS,
  );
  if (declared === undefined || observed === undefined) return { ok: false };
  if (!WRITER_DISCOVERY_SOURCE_KINDS.has(event.discoverySourceKind)) return { ok: false };
  const kind = event.discoverySourceKind;
  if (kind === "none" && (declared !== null || observed !== null)) return { ok: false };
  if (kind === "observed_user_agent" && (declared !== null || observed === null)) return { ok: false };
  if (kind === "declared_header" && (declared === null || declared === "declared-receipt-referral")) {
    return { ok: false };
  }
  if (kind === "declared_receipt_referral" && declared !== "declared-receipt-referral") return { ok: false };
  const collapsed = event.agentDiscoverySource == null
    ? (kind === "none" ? null : undefined)
    : canonicalDiscoverySourceLabel(event.agentDiscoverySource, CANONICAL_AGENT_DISCOVERY_SOURCES);
  if (collapsed === undefined) return { ok: false };
  if (kind === "none" && collapsed !== null) return { ok: false };
  if (kind === "observed_user_agent" && collapsed !== observed) return { ok: false };
  if ((kind === "declared_header" || kind === "declared_receipt_referral") && collapsed !== declared) {
    return { ok: false };
  }
  return {
    ok: true,
    declared,
    observed,
    kind,
    collapsed,
    verification: "unverified",
  };
}

export function sanitizeSettlementSourceDeliveryAttribution(event) {
  if (event === null || typeof event !== "object" || Array.isArray(event)) return null;
  const split = eventDiscoverySplitForSnapshot(event);
  if (!split.ok) return null;
  const originClass = CANONICAL_EVENT_ORIGIN_CLASSES.has(event.originClass)
    ? event.originClass
    : "unknown";
  const originVerification = originClass === "unknown"
    ? "unknown"
    : ORIGIN_VERIFICATION_BY_CLASS[originClass];
  let responseStatus = null;
  if (event.status !== null && event.status !== undefined) {
    if (!Number.isInteger(event.status) || event.status < 100 || event.status > 999) return null;
    responseStatus = event.status;
  }
  let responseResult = null;
  if (event.result !== null && event.result !== undefined) {
    if (
      typeof event.result !== "string"
      || event.result.length === 0
      || event.result.length > 32
      || !CANONICAL_COMMERCE_RESULTS.has(event.result)
    ) {
      return null;
    }
    responseResult = event.result;
  }
  return freezeExactSourceDeliverySnapshot({
    schemaVersion: SETTLEMENT_SOURCE_DELIVERY_ATTRIBUTION_SCHEMA,
    originClass,
    originVerification,
    declaredDiscoverySource: split.declared,
    observedDiscoverySource: split.observed,
    collapsedDiscoverySource: split.collapsed,
    discoverySourceKind: split.kind,
    discoverySourceVerification: split.verification,
    responseStatus,
    responseResult,
    buyerValidOutput: "unknown",
    deliveryValidation: responseStatus === null ? "unknown" : "not_checked",
    deliveryValidationAuthority: "none",
    customerDemand: "unknown",
    repeatDemand: "unknown",
  });
}

export function isCanonicalSettlementSourceDeliveryAttribution(value) {
  return freezeExactSourceDeliverySnapshot(value) !== null;
}

const PAYMENT_CLASS_SUMMARY_LABELS = new Set([
  "internal",
  "validation",
  "incentivized",
  "affiliated",
  "independent",
  "unclassified",
]);
const PAYER_CONTINUITY_SUMMARY_LABELS = new Set([
  "matched_request_pseudonym",
  "onchain_only",
]);
const PROTOCOL_SUMMARY_LABELS = new Set(["x402", "mpp", "unknown"]);
const SOURCE_EVENT_ID_SUMMARY_PATTERN = /^[A-Za-z0-9._:-]{1,36}$/;

function boundedSummaryId(value) {
  if (typeof value !== "string" || !SOURCE_EVENT_ID_SUMMARY_PATTERN.test(value)) return null;
  return value;
}

function boundedSummaryTimestamp(value) {
  return canonicalIsoTimestampMs(value) === null ? null : value;
}

function boundedSummaryRoute(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > CLASSIFIER_ROUTE_MAX_LENGTH) {
    return "/:unknown";
  }
  if (CANONICAL_CLASSIFIER_ROUTES.has(value)) return value;
  if (CLASSIFIER_UNMATCHED_ROUTE_FORM.test(value)) return value;
  return "/:unknown";
}

function boundedSummaryAmount(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > WRITER_SETTLEMENT_AMOUNT_MAX_LENGTH) {
    return null;
  }
  return /^\d+$/.test(value) ? value : null;
}

export function unknownSettlementSourceDeliverySummary() {
  return Object.freeze({
    schemaVersion: SETTLEMENT_SOURCE_DELIVERY_SUMMARY_SCHEMA,
    originClass: "unknown",
    originVerification: "unknown",
    declaredDiscoverySource: null,
    observedDiscoverySource: null,
    collapsedDiscoverySource: null,
    discoverySourceKind: "unknown",
    discoverySourceVerification: "unknown",
    responseStatus: null,
    responseResult: null,
    buyerValidOutput: "unknown",
    deliveryValidation: "unknown",
    deliveryValidationAuthority: "none",
    customerDemand: "unknown",
    repeatDemand: "unknown",
    settlementState: "unknown",
    route: "/:unknown",
    protocol: "unknown",
    paymentClass: "unknown",
    payerContinuity: "unknown",
    amountAtomic: null,
    sourceEventId: null,
    sourceEventTimestamp: null,
  });
}

export function summarizeSettlementSourceDelivery(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return unknownSettlementSourceDeliverySummary();
  }
  const attribution = hasOwn(record, "sourceDeliveryAttribution")
    ? freezeExactSourceDeliverySnapshot(record.sourceDeliveryAttribution)
    : null;
  const unknown = unknownSettlementSourceDeliverySummary();
  const source = attribution || unknown;
  const paymentClass = PAYMENT_CLASS_SUMMARY_LABELS.has(record.paymentClass)
    ? record.paymentClass
    : "unknown";
  const payerContinuity = PAYER_CONTINUITY_SUMMARY_LABELS.has(record.payerContinuity)
    ? record.payerContinuity
    : "unknown";
  const protocol = PROTOCOL_SUMMARY_LABELS.has(record.protocol) ? record.protocol : "unknown";
  return Object.freeze({
    schemaVersion: SETTLEMENT_SOURCE_DELIVERY_SUMMARY_SCHEMA,
    originClass: source.originClass,
    originVerification: source.originVerification,
    declaredDiscoverySource: source.declaredDiscoverySource,
    observedDiscoverySource: source.observedDiscoverySource,
    collapsedDiscoverySource: source.collapsedDiscoverySource,
    discoverySourceKind: source.discoverySourceKind,
    discoverySourceVerification: source.discoverySourceVerification,
    responseStatus: source.responseStatus,
    responseResult: source.responseResult,
    buyerValidOutput: "unknown",
    deliveryValidation: source.deliveryValidation,
    deliveryValidationAuthority: "none",
    customerDemand: "unknown",
    repeatDemand: "unknown",
    settlementState: record.state === "reconciled" ? "reconciled" : "unknown",
    route: boundedSummaryRoute(record.route),
    protocol,
    paymentClass,
    payerContinuity,
    amountAtomic: boundedSummaryAmount(record.amountAtomic),
    sourceEventId: boundedSummaryId(record.sourceEventId),
    sourceEventTimestamp: boundedSummaryTimestamp(record.sourceEventTimestamp),
  });
}

const PAID_SUCCESS_EVIDENCE_KEYS = Object.freeze([
  "credentialFingerprint",
  "id",
  "method",
  "originClass",
  "payerClass",
  "paymentProtocol",
  "requestDigest",
  "requestStartedAt",
  "responseDigest",
  "responseFinishedAt",
  "route",
  "runtimeAttribution",
  "settlementReference",
  "source",
  "v",
  "validatorAuthority",
  "validatorSource",
  "validatorVerdict",
]);
const PAID_SUCCESS_V2_KEYS = Object.freeze([
  ...PAID_SUCCESS_EVIDENCE_KEYS,
  ...Object.keys(paidSuccessCallerObservations(null)),
].sort());

function isCanonicalPaidSuccessEvidence(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.v !== 1 && value.v !== PAID_SUCCESS_V2) return false;
  const required = value.v === PAID_SUCCESS_V2 ? PAID_SUCCESS_V2_KEYS : PAID_SUCCESS_EVIDENCE_KEYS;
  const keys = Object.keys(value).sort();
  if (
    keys.length !== required.length
    || keys.some((key, index) => key !== required[index])
  ) {
    return false;
  }
  if (value.v === PAID_SUCCESS_V2
    && Object.entries(paidSuccessCallerObservations(value)).some(([key, field]) => value[key] !== field)) return false;
  if (!isCanonicalEventId(value.id)) return false;
  const startedAtMs = canonicalIsoTimestampMs(value.requestStartedAt);
  const finishedAtMs = canonicalIsoTimestampMs(value.responseFinishedAt);
  if (startedAtMs === null || finishedAtMs === null || finishedAtMs < startedAtMs) return false;
  if (!isCanonicalHttpMethod(value.method)) return false;
  if (!isCanonicalClassifierRoute(value.route, "paid", true)) return false;
  if (!CANONICAL_EVENT_ORIGIN_CLASSES.has(value.originClass)) return false;
  if (
    value.source !== "direct-or-unattributed"
    && !CANONICAL_AGENT_DISCOVERY_SOURCES.has(value.source)
  ) {
    return false;
  }
  if (value.payerClass !== "unclassified" && !PAYMENT_CLASSES.has(value.payerClass)) return false;
  if (!PAID_EVIDENCE_DIGEST_PATTERN.test(value.requestDigest)) return false;
  if (!PAID_EVIDENCE_DIGEST_PATTERN.test(value.credentialFingerprint)) return false;
  if (!PAID_EVIDENCE_DIGEST_PATTERN.test(value.responseDigest)) return false;
  if (!isCanonicalSettlementReference(value.settlementReference)) return false;
  if (!CANONICAL_PAYMENT_PROTOCOLS.has(value.paymentProtocol)) return false;
  return value.runtimeAttribution === PAID_EVIDENCE_RUNTIME_ATTRIBUTION
    && value.validatorVerdict === PAID_EVIDENCE_VALIDATOR_VERDICT
    && value.validatorAuthority === PAID_EVIDENCE_VALIDATOR_AUTHORITY
    && value.validatorSource === PAID_EVIDENCE_VALIDATOR_SOURCE;
}

function canonicalPaidSuccessEvidence(value) {
  try {
    const canonical = {
      v: value?.v,
      id: value?.id,
      requestStartedAt: value?.requestStartedAt,
      responseFinishedAt: value?.responseFinishedAt,
      method: value?.method,
      route: value?.route,
      originClass: value?.originClass,
      source: value?.source,
      payerClass: value?.payerClass,
      requestDigest: value?.requestDigest,
      credentialFingerprint: value?.credentialFingerprint,
      responseDigest: value?.responseDigest,
      settlementReference: value?.settlementReference,
      paymentProtocol: value?.paymentProtocol,
      runtimeAttribution: value?.runtimeAttribution,
      validatorVerdict: value?.validatorVerdict,
      validatorAuthority: value?.validatorAuthority,
      validatorSource: value?.validatorSource,
      ...(value?.v === PAID_SUCCESS_V2 ? paidSuccessCallerObservations(value) : {}),
    };
    return isCanonicalPaidSuccessEvidence(canonical) ? Object.freeze(canonical) : null;
  } catch {
    return null;
  }
}

function rareFunnelEvidenceKeysAccepted(value) {
  const seen = [];
  for (const key of Object.keys(value).sort()) {
    if (key === "paymentFailureEvidence" || key === "actorEpoch") continue;
    seen.push(key);
  }
  return seen.length === RARE_FUNNEL_EVIDENCE_KEYS.length
    && seen.every((key, index) => key === RARE_FUNNEL_EVIDENCE_KEYS[index]);
}

function isCanonicalRareFunnelEvidence(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (!rareFunnelEvidenceKeysAccepted(value)) return false;
  if (value.v !== 1 || value.schemaVersion !== RARE_FUNNEL_EVIDENCE_SCHEMA) return false;
  if (value.captureVersion !== RARE_FUNNEL_CAPTURE_VERSION) return false;
  if (
    value.captureProvenance !== RARE_FUNNEL_CAPTURE_PROVENANCE.httpMiddleware
    && value.captureProvenance !== RARE_FUNNEL_CAPTURE_PROVENANCE.mcpTypedAdapter
  ) {
    return false;
  }
  if (eventTimestampMs(value) === null) return false;
  if (!isCanonicalEventId(value.id) || !isCanonicalActorKey(value.actor)) return false;
  if (hasOwn(value, "actorEpoch") && !isCanonicalActorKey(value.actorEpoch)) return false;
  if (!CANONICAL_EVENT_ORIGIN_CLASSES.has(value.originClass)) return false;
  if (value.agentDiscoverySource !== null && !CANONICAL_AGENT_DISCOVERY_SOURCES.has(value.agentDiscoverySource)) {
    return false;
  }
  if (!isCanonicalHttpMethod(value.method)) return false;
  if (value.kind !== "paid" || value.matched !== true) return false;
  if (!isCanonicalClassifierRoute(value.route, value.kind, value.matched)) return false;
  if (value.paymentPresent !== true) return false;
  if (typeof value.paymentCredentialParsed !== "boolean") return false;
  if (!CANONICAL_PAYMENT_PROTOCOLS.has(value.paymentProtocol)) return false;
  if (!isNullableCanonicalActorKey(value.paymentActor)) return false;
  if (value.paymentCredentialParsed) {
    if (!isCanonicalActorKey(value.paymentActor)) return false;
  } else if (value.paymentActor !== null) {
    return false;
  }
  if (!Number.isInteger(value.status) || value.status < 100 || value.status > 999) return false;
  if (!isCanonicalPaymentFailureCode(value.paymentFailureCode, {
    paymentPresent: true,
    status: value.status,
  })) {
    return false;
  }
  if (!storedPaymentFailureEvidenceAccepted(value)) return false;
  if (typeof value.replayed !== "boolean") return false;
  if (!isBoundedString(value.result, 32)) return false;
  if (value.usefulness !== RARE_FUNNEL_USEFULNESS_UNKNOWN) return false;
  return true;
}

function canonicalRareFunnelEvidence(value) {
  try {
    const canonical = {
      v: value?.v,
      schemaVersion: value?.schemaVersion,
      captureVersion: value?.captureVersion,
      captureProvenance: value?.captureProvenance,
      id: value?.id,
      ts: value?.ts,
      originClass: value?.originClass,
      actor: value?.actor,
      ...(hasOwn(value, "actorEpoch") ? { actorEpoch: value.actorEpoch } : {}),
      paymentActor: value?.paymentActor ?? null,
      agentDiscoverySource: value?.agentDiscoverySource ?? null,
      method: value?.method,
      route: value?.route,
      kind: value?.kind,
      matched: value?.matched,
      paymentPresent: value?.paymentPresent,
      paymentCredentialParsed: value?.paymentCredentialParsed,
      paymentProtocol: value?.paymentProtocol,
      paymentFailureCode: value?.paymentFailureCode ?? null,
      ...(hasOwn(value, "paymentFailureEvidence")
        ? { paymentFailureEvidence: value.paymentFailureEvidence ?? null }
        : {}),
      result: value?.result,
      status: value?.status,
      replayed: value?.replayed,
      usefulness: value?.usefulness,
    };
    return isCanonicalRareFunnelEvidence(canonical) ? Object.freeze(canonical) : null;
  } catch {
    return null;
  }
}

function rareFunnelEvidenceFromHttpEvent(event, { captureProvenance = RARE_FUNNEL_CAPTURE_PROVENANCE.httpMiddleware } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  if (event.kind !== "paid" || event.matched !== true || event.paymentPresent !== true) return null;
  return canonicalRareFunnelEvidence({
    v: 1,
    schemaVersion: RARE_FUNNEL_EVIDENCE_SCHEMA,
    captureVersion: RARE_FUNNEL_CAPTURE_VERSION,
    captureProvenance,
    id: event.id,
    ts: event.ts,
    originClass: event.originClass,
    actor: event.actor,
    ...(hasOwn(event, "actorEpoch") ? { actorEpoch: event.actorEpoch } : {}),
    paymentActor: event.paymentActor,
    agentDiscoverySource: event.agentDiscoverySource,
    method: event.method,
    route: event.route,
    kind: event.kind,
    matched: event.matched,
    paymentPresent: true,
    paymentCredentialParsed: event.paymentCredentialParsed === true,
    paymentProtocol: event.paymentProtocol,
    paymentFailureCode: event.paymentFailureCode,
    ...(hasOwn(event, "paymentFailureEvidence")
      ? { paymentFailureEvidence: event.paymentFailureEvidence }
      : {}),
    result: event.result,
    status: event.status,
    replayed: event.replayed === true,
    usefulness: RARE_FUNNEL_USEFULNESS_UNKNOWN,
  });
}

function rareFunnelEvidenceFromMcpTypedEvent(event) {
  if (!isCanonicalMcpTypedCommerceEvent(event)) return null;
  if (event.paymentPresent !== true) return null;
  const tool = event.binding?.tool;
  if (typeof tool !== "string" || !MCP_TYPED_CLOSED_TOOLS.has(tool)) return null;
  // Map closed MCP tools onto the paid /mcp classifier route. Actor remains an
  // opaque per-event hash key for grouping only, not continuity or identity.
  const actor = createHash("sha256")
    .update(`mcp-typed-rare:${event.id}`)
    .digest("hex")
    .slice(0, 24);
  const paymentActor = event.paymentCredentialParsed === true
    ? createHash("sha256")
      .update(`mcp-typed-payer:${event.id}`)
      .digest("hex")
      .slice(0, 24)
    : null;
  const status = event.result === "challenge"
    ? 402
    : event.result === "application_failure" || event.result === "settlement_failure"
      ? 502
      : event.result === "paid_success" || event.result === "replay_success"
        ? 200
        : event.result === "telemetry_incomplete"
          ? 200
          : 400;
  const result = event.result === "paid_success"
    ? "paid_success"
    : event.result === "replay_success"
      ? "replay_success"
      : event.result === "challenge"
        ? "challenge"
        : event.result === "application_failure" || event.result === "settlement_failure"
          ? "service_failure"
          : "paid_route_response";
  return canonicalRareFunnelEvidence({
    v: 1,
    schemaVersion: RARE_FUNNEL_EVIDENCE_SCHEMA,
    captureVersion: RARE_FUNNEL_CAPTURE_VERSION,
    captureProvenance: RARE_FUNNEL_CAPTURE_PROVENANCE.mcpTypedAdapter,
    id: event.id,
    ts: event.ts,
    // The rare-row vocabulary has no validation class. A proof-checked
    // internal-token marker is the same verified internal population as HTTP.
    // A declared source or an unverified marker stays unattributed external
    // and is not independent. The raw marker is not copied onto this row.
    originClass: isCanonicalMcpTypedAttribution(event.requestAttribution) ? "internal" : "external",
    actor,
    paymentActor,
    agentDiscoverySource: typeof event.declaredAgentDiscoverySource === "string"
      ? event.declaredAgentDiscoverySource
      : null,
    method: "POST",
    route: "/mcp",
    kind: "paid",
    matched: true,
    paymentPresent: true,
    paymentCredentialParsed: event.paymentCredentialParsed === true,
    paymentProtocol: "x402",
    paymentFailureCode: status >= 400
      ? (event.result === "application_failure"
        ? PAYMENT_FAILURE_CODE.applicationValidationFailed
        : PAYMENT_FAILURE_CODE.unknownFailure)
      : null,
    paymentFailureEvidence: status >= 400 ? PAYMENT_FAILURE_EVIDENCE.httpStatus : null,
    result,
    status,
    replayed: event.result === "replay_success",
    usefulness: RARE_FUNNEL_USEFULNESS_UNKNOWN,
  });
}

async function readRareFunnelEvidence(filePath) {
  try {
    const contents = await readFile(filePath, "utf8");
    const byId = new Map();
    let unusableRecordCount = 0;
    for (const line of contents.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        const canonical = canonicalRareFunnelEvidence(parsed);
        if (!canonical) {
          unusableRecordCount += 1;
          continue;
        }
        if (!byId.has(canonical.id)) byId.set(canonical.id, canonical);
      } catch {
        unusableRecordCount += 1;
      }
    }
    return {
      records: [...byId.values()],
      unusableRecordCount,
      filePresent: true,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { records: [], unusableRecordCount: 0, filePresent: false };
    }
    throw error;
  }
}

function summarizeDurableRareFunnel({
  generatedAtMs,
  requestedWindowDays,
  retainedRecords,
  currentRead,
  rotatedRead,
  rareMaxBytes,
  credentialAttemptSinceMs,
}) {
  const safeDays = Math.max(1, Math.min(365, Number(requestedWindowDays) || 90));
  const requestedWindowStartMs = generatedAtMs - safeDays * DAY_MS;
  const times = retainedRecords
    .map((record) => eventTimestampMs(record))
    .filter((ms) => ms !== null);
  const retainedObservationStartMs = times.length ? Math.min(...times) : null;
  const retainedObservationEndMs = times.length ? Math.max(...times) : null;
  const retainedObservationStartsBeforeRequestedWindow = retainedObservationStartMs !== null
    && retainedObservationStartMs <= requestedWindowStartMs;
  // A retained row predating the requested window does not prove the writer
  // observed every moment since then. v1 has no durable continuity marker, so
  // the full-window claim must remain unknown even when its bounded tail is old.
  const captureContinuityProven = false;
  const complete = captureContinuityProven
    && retainedObservationStartsBeforeRequestedWindow;
  const windowed = retainedRecords.filter((record) => {
    const ms = eventTimestampMs(record);
    return ms !== null && ms >= requestedWindowStartMs && ms <= generatedAtMs;
  });
  const sinceFiltered = windowed.filter((record) => (
    credentialAttemptSinceMs === null || eventTimestampMs(record) >= credentialAttemptSinceMs
  ));
  const rareByOrigin = {
    verifiedInternal: [],
    selfReportedOwnerMonitor: [],
    unattributedExternal: [],
    otherRetained: [],
  };
  for (const record of sinceFiltered) {
    if (record.originClass === "internal") rareByOrigin.verifiedInternal.push(record);
    else if (record.originClass === "owner_monitor") rareByOrigin.selfReportedOwnerMonitor.push(record);
    else if (record.originClass === "external") rareByOrigin.unattributedExternal.push(record);
    else rareByOrigin.otherRetained.push(record);
  }
  // Public rare payment counters are the unattributed external population.
  // Verified internal and self-reported owner-monitor rows stay in
  // originPopulations so they are neither promoted nor discarded.
  const paymentHeaderEvents = rareByOrigin.unattributedExternal;
  const parseable = paymentHeaderEvents.filter((record) => record.paymentCredentialParsed === true);
  const actors = new Map();
  const paidActors = new Map();
  const byResult = emptyCounts();
  const byRoute = emptyCounts();
  const byProtocol = emptyCounts();
  const byCaptureProvenance = emptyCounts();
  let paidSuccessEvents = 0;
  let paymentErrorEvents = 0;
  let paymentUnknownOrPartialEvents = 0;
  for (const record of paymentHeaderEvents) {
    increment(byResult, record.result);
    increment(byRoute, record.route);
    if (record.paymentProtocol) increment(byProtocol, record.paymentProtocol);
    increment(byCaptureProvenance, record.captureProvenance);
    const attemptActor = record.paymentActor || record.actor;
    if (record.paymentCredentialParsed) {
      actors.set(attemptActor, (actors.get(attemptActor) || 0) + 1);
    }
    if (record.result === "paid_success") {
      paidSuccessEvents += 1;
      paidActors.set(attemptActor, (paidActors.get(attemptActor) || 0) + 1);
    } else if (record.status >= 400) {
      paymentErrorEvents += 1;
    } else if (record.result !== "replay_success") {
      paymentUnknownOrPartialEvents += 1;
    }
  }
  const integrityStatus = (currentRead.unusableRecordCount > 0 || rotatedRead.unusableRecordCount > 0)
    ? COMMERCE_INTEGRITY_UNUSABLE_RECORDS
    : COMMERCE_INTEGRITY_OK;
  const retainedUtcBounds = conservativeRetainedUtcBounds({
    retainedObservationStartMs,
    retainedObservationEndMs,
  });
  return {
    schemaVersion: RARE_FUNNEL_EVIDENCE_SCHEMA,
    captureVersion: RARE_FUNNEL_CAPTURE_VERSION,
    resetPolicy: RARE_FUNNEL_RESET_POLICY,
    captureProvenanceAllowed: Object.values(RARE_FUNNEL_CAPTURE_PROVENANCE),
    coverage: {
      requestedWindowDays: safeDays,
      requestedWindowStart: new Date(requestedWindowStartMs).toISOString(),
      requestedWindowEnd: new Date(generatedAtMs).toISOString(),
      requestedWindowComplete: complete,
      requestedWindowCoverage: complete
        ? COMMERCE_COVERAGE_COMPLETE
        : COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
      retainedObservationStartsBeforeRequestedWindow,
      captureContinuityProven,
      ...retainedUtcBounds,
      retainedParseableRecordCount: retainedRecords.length,
      integrityStatus,
      integrity: {
        currentFile: {
          filePresent: currentRead.filePresent,
          parseableRecordCount: currentRead.records.length,
          unusableRecordCount: currentRead.unusableRecordCount,
        },
        rotatedFile: {
          filePresent: rotatedRead.filePresent,
          parseableRecordCount: rotatedRead.records.length,
          unusableRecordCount: rotatedRead.unusableRecordCount,
        },
      },
    },
    boundaries: {
      noHistoricalBackfill: true,
      actorHashNotIndependentIdentity: true,
      actorCountsAreNotOperatorCounts: true,
      zeroNeverMeansHistoricalZeroWhenCoverageIncomplete: true,
      rawCredentialsNeverRetained: true,
      usefulnessRemainsUnknownWithoutSeparateAuthority: true,
      doesNotClassifyRevenue: true,
      streamCountersRemainStreamLocal: true,
      verifiedInternalIsNotExternalDemand: true,
      selfReportedIsNotIndependent: true,
      unattributedIsNotIndependent: true,
      historicalIdentityBackfill: false,
    },
    paymentHeaderEvents: paymentHeaderEvents.length,
    parseableCredentialAttemptEvents: parseable.length,
    unparseablePaymentHeaderEvents: paymentHeaderEvents.length - parseable.length,
    parseableCredentialAttemptActors: actors.size,
    repeatParseableCredentialAttemptActors: [...actors.values()].filter((count) => count > 1).length,
    paidSuccessEvents,
    paidSuccessActors: paidActors.size,
    independentOperatorCount: null,
    independentUsefulDemand: "unknown",
    paymentErrorEvents,
    paymentUnknownOrPartialEvents,
    byResult,
    byRoute,
    byProtocol,
    byCaptureProvenance,
    originPopulations: {
      schemaVersion: "samedaydesk.commerce-rare-origin-populations.v1",
      historicalBackfill: false,
      unattributedIsNotIndependent: true,
      selfReportedGrantsTrust: false,
      verifiedInternal: {
        ...summarizeRarePaymentPopulation(rareByOrigin.verifiedInternal),
        verification: "verified_internal_token",
      },
      selfReportedOwnerMonitor: {
        ...summarizeRarePaymentPopulation(rareByOrigin.selfReportedOwnerMonitor),
        verification: "unverified",
      },
      unattributedExternal: {
        ...summarizeRarePaymentPopulation(rareByOrigin.unattributedExternal),
        verification: "unverified",
      },
      otherRetained: {
        ...summarizeRarePaymentPopulation(rareByOrigin.otherRetained),
        verification: "unverified",
      },
    },
    boundedBytes: rareMaxBytes * 2,
  };
}

function summarizeRarePaymentPopulation(records) {
  const byResult = emptyCounts();
  let parseableCredentialAttemptEvents = 0;
  let paidSuccessEvents = 0;
  let paymentErrorEvents = 0;
  let paymentUnknownOrPartialEvents = 0;
  for (const record of records) {
    increment(byResult, record.result);
    if (record.paymentCredentialParsed) parseableCredentialAttemptEvents += 1;
    if (record.result === "paid_success") paidSuccessEvents += 1;
    else if (record.status >= 400) paymentErrorEvents += 1;
    else if (record.result !== "replay_success") paymentUnknownOrPartialEvents += 1;
  }
  return {
    paymentHeaderEvents: records.length,
    parseableCredentialAttemptEvents,
    unparseablePaymentHeaderEvents: records.length - parseableCredentialAttemptEvents,
    paidSuccessEvents,
    paymentErrorEvents,
    paymentUnknownOrPartialEvents,
    byResult,
    independentOperatorCount: null,
    independentUsefulDemand: "unknown",
    provedOutsideDemand: false,
    independentDemand: false,
  };
}

const MCP_TYPED_COMMERCE_SOURCE = "mcp_typed_outcome";
const MCP_TYPED_COMMERCE_AUTHORITY = "seller_declared";
const MCP_TYPED_COMMERCE_EVIDENCE_CLASS = "seller_operational";
const MCP_TYPED_ATTRIBUTION_SCHEMA = "samedaydesk.mcp-request-attribution.v1";
const MCP_TYPED_ATTRIBUTION_MARKER_DOMAIN = "samedaydesk.mcp-request-attribution-marker.v1\0";
const MCP_TYPED_ATTRIBUTION_PROOF_DOMAIN = "samedaydesk.mcp-request-attribution-proof.v1\0";
const MCP_TYPED_ATTRIBUTION_MARKER_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/u;
const MCP_TYPED_ATTRIBUTION_KEYS = Object.freeze([
  "classification",
  "evidence",
  "markerDigest",
  "schemaVersion",
]);
const MCP_TYPED_ATTESTED_ATTRIBUTION_KEYS = Object.freeze([
  ...MCP_TYPED_ATTRIBUTION_KEYS,
  "proof",
]);
const MCP_TYPED_COMMERCE_KEYS = Object.freeze([
  "accounting",
  "action",
  "applicationOutcome",
  "authority",
  "binding",
  "chainTruth",
  "demand",
  "evidenceClass",
  "handlerInvoked",
  "id",
  "independentUse",
  "payerIdentity",
  "paymentCredentialParsed",
  "paymentPresent",
  "reason",
  "result",
  "revenue",
  "settlementState",
  "sourceContract",
  "ts",
  "v",
]);
const MCP_TYPED_ATTRIBUTED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_COMMERCE_KEYS,
  "requestAttribution",
]);
const MCP_TYPED_DECLARED_SOURCE_KEY = "declaredAgentDiscoverySource";
const MCP_TYPED_DECLARED_SOURCE_LABELS = new Set(DECLARED_AGENT_DISCOVERY_SOURCES.values());
const MCP_TYPED_SOURCED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_COMMERCE_KEYS,
  MCP_TYPED_DECLARED_SOURCE_KEY,
]);
const MCP_TYPED_ATTRIBUTED_SOURCED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_ATTRIBUTED_COMMERCE_KEYS,
  MCP_TYPED_DECLARED_SOURCE_KEY,
]);
const MCP_TYPED_SETTLEMENT_FACT_KEYS = Object.freeze([
  "paymentProtocol",
  "route",
  "settlementAmountAtomic",
  "settlementCurrency",
  "settlementNetwork",
  "settlementPayee",
  "settlementReference",
]);
const MCP_TYPED_SETTLED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_COMMERCE_KEYS,
  ...MCP_TYPED_SETTLEMENT_FACT_KEYS,
]);
const MCP_TYPED_ATTRIBUTED_SETTLED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_ATTRIBUTED_COMMERCE_KEYS,
  ...MCP_TYPED_SETTLEMENT_FACT_KEYS,
]);
const MCP_TYPED_SOURCED_SETTLED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_SOURCED_COMMERCE_KEYS,
  ...MCP_TYPED_SETTLEMENT_FACT_KEYS,
]);
const MCP_TYPED_ATTRIBUTED_SOURCED_SETTLED_COMMERCE_KEYS = Object.freeze([
  ...MCP_TYPED_ATTRIBUTED_SOURCED_COMMERCE_KEYS,
  ...MCP_TYPED_SETTLEMENT_FACT_KEYS,
]);
const MCP_TYPED_TX = /^0x[0-9a-f]{64}$/;
const MCP_TYPED_NETWORK = /^[a-z0-9]+:[a-z0-9._-]+$/;
const MCP_TYPED_AMOUNT = /^[1-9]\d{0,77}$/;
const MCP_TYPED_HEX = /^[0-9a-f]{64}$/u;
const MCP_TYPED_TOKEN = /^[a-z][a-z0-9_]{0,63}$/u;
const MCP_TYPED_SKU = /^[a-z][a-z0-9-]{0,95}$/u;
const MCP_TYPED_CLOSED_TOOLS = Object.freeze(new Set([
  "agent_discoverability_audit",
  "agent_surface_budget_audit",
  "contract_qualified_search",
  "deep_audit",
  "enrich",
  "extract",
  "morpho_market_underwrite",
  "morpho_position",
  "morpho_preliquidation_replay",
  "morpho_protection",
  "opportunity_preflight",
  "payment_offer_preflight",
  "read",
  "scan",
  "schemaforge",
  "seller_integrity_audit",
  "settlement_proof",
  "solana_transaction_receipt",
  "stateful_wallet_policy_conformance",
  "transaction_receipt",
  "wallet_enrich",
  "wallet_policy_conformance",
  "sep2127_audit",
  "x402_budget_audit",
]));
const MCP_TYPED_ACTIONS = new Set(["drop", "emit"]);
const MCP_TYPED_RESULTS = new Set([
  "application_failure",
  "challenge",
  "invalid",
  "paid_success",
  "protocol_discovery",
  "replay_success",
  "settlement_failure",
  "telemetry_incomplete",
]);
const MCP_TYPED_REASONS = new Set([
  "invalid_catalog_binding",
  "invalid_notification_state",
  "invalid_typed_outcome",
  "issued_offer_binding_mismatch",
  "jsonrpc_notification",
  "request_response_id_mismatch",
  "settlement_outcome_unknown",
  "typed_application_failure",
  "typed_paid_success",
  "typed_payment_required",
  "typed_replay_success",
  "typed_settlement_failure",
  "verified_without_execution",
]);
const MCP_TYPED_APPLICATION = new Set(["error", "not_run", "replay", "success"]);
const MCP_TYPED_SETTLEMENT = new Set(["failed", "not_attempted", "succeeded", "unknown"]);
const MCP_TYPED_DROP_REASONS = new Set([
  "invalid_catalog_binding",
  "invalid_notification_state",
  "invalid_typed_outcome",
  "issued_offer_binding_mismatch",
  "request_response_id_mismatch",
]);

function exactObjectKeys(value, keys) {
  return (
    value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())
  );
}

export function digestMcpTypedAttributionMarker(marker) {
  if (typeof marker !== "string" || !MCP_TYPED_ATTRIBUTION_MARKER_PATTERN.test(marker)) return null;
  return createHash("sha256")
    .update(MCP_TYPED_ATTRIBUTION_MARKER_DOMAIN)
    .update(marker)
    .digest("hex");
}

function canonicalMcpTypedAttribution(value) {
  if (!exactObjectKeys(value, MCP_TYPED_ATTRIBUTION_KEYS)) return null;
  if (value.schemaVersion !== MCP_TYPED_ATTRIBUTION_SCHEMA) return null;
  if (value.classification !== "validation") return null;
  if (value.evidence !== "internal_token") return null;
  if (!MCP_TYPED_HEX.test(value.markerDigest)) return null;
  return {
    schemaVersion: MCP_TYPED_ATTRIBUTION_SCHEMA,
    classification: "validation",
    evidence: "internal_token",
    markerDigest: value.markerDigest,
  };
}

function mcpTypedAttributionProof(value, secret) {
  return createHmac("sha256", secret)
    .update(MCP_TYPED_ATTRIBUTION_PROOF_DOMAIN)
    .update(value.schemaVersion)
    .update("\0")
    .update(value.classification)
    .update("\0")
    .update(value.evidence)
    .update("\0")
    .update(value.markerDigest)
    .digest("hex");
}

function verifyMcpTypedAttribution(value, secret) {
  if (!exactObjectKeys(value, MCP_TYPED_ATTESTED_ATTRIBUTION_KEYS)) return null;
  const canonical = canonicalMcpTypedAttribution({
    schemaVersion: value.schemaVersion,
    classification: value.classification,
    evidence: value.evidence,
    markerDigest: value.markerDigest,
  });
  if (!canonical || !MCP_TYPED_HEX.test(value.proof)) return null;
  if (!safeEqual(value.proof, mcpTypedAttributionProof(canonical, secret))) return null;
  return canonical;
}

function isCanonicalMcpTypedAttribution(value) {
  return canonicalMcpTypedAttribution(value) !== null;
}

function canonicalMcpTypedDeclaredSource(value) {
  try {
    if (typeof value !== "string") return null;
    const asLabel = canonicalDiscoverySourceLabel(value, MCP_TYPED_DECLARED_SOURCE_LABELS);
    if (typeof asLabel === "string") return asLabel;
    return classifyDeclaredAgentDiscoverySource(value);
  } catch {
    return null;
  }
}

function isClosedMcpTypedBinding(binding) {
  if (!exactObjectKeys(binding, ["issuedOfferDigest", "productSku", "resource", "tool"])) return false;
  if (!MCP_TYPED_TOKEN.test(binding.tool) || !MCP_TYPED_CLOSED_TOOLS.has(binding.tool)) return false;
  if (!MCP_TYPED_SKU.test(binding.productSku)) return false;
  if (binding.productSku !== `samedaydesk-${binding.tool.replaceAll("_", "-")}`) return false;
  if (binding.resource !== `mcp://tool/${binding.tool}`) return false;
  return MCP_TYPED_HEX.test(binding.issuedOfferDigest);
}

function isNullMcpTypedBinding(binding) {
  return exactObjectKeys(binding, ["issuedOfferDigest", "productSku", "resource", "tool"])
    && binding.issuedOfferDigest === null
    && binding.productSku === null
    && binding.resource === null
    && binding.tool === null;
}

function isStoredMcpTypedDecisionFields(value) {
  if (!MCP_TYPED_ACTIONS.has(value.action)) return false;
  if (!MCP_TYPED_RESULTS.has(value.result)) return false;
  if (!MCP_TYPED_REASONS.has(value.reason)) return false;
  if (!MCP_TYPED_APPLICATION.has(value.applicationOutcome)) return false;
  if (!MCP_TYPED_SETTLEMENT.has(value.settlementState)) return false;
  if (typeof value.paymentPresent !== "boolean") return false;
  if (typeof value.paymentCredentialParsed !== "boolean") return false;
  if (typeof value.handlerInvoked !== "boolean") return false;
  if (value.action === "drop") {
    return value.result === "invalid"
      && MCP_TYPED_DROP_REASONS.has(value.reason)
      && value.paymentPresent === false
      && value.paymentCredentialParsed === false
      && value.handlerInvoked === false
      && value.applicationOutcome === "not_run"
      && value.settlementState === "not_attempted"
      && isNullMcpTypedBinding(value.binding);
  }
  if (value.action !== "emit" || value.result === "invalid") return false;
  if (!isClosedMcpTypedBinding(value.binding)) return false;
  if (value.result === "paid_success") {
    return value.reason === "typed_paid_success"
      && value.applicationOutcome === "success"
      && value.handlerInvoked === true
      && value.paymentPresent === true
      && value.paymentCredentialParsed === true
      && value.settlementState === "succeeded";
  }
  if (value.result === "challenge") {
    return value.reason === "typed_payment_required"
      && value.applicationOutcome === "not_run"
      && value.handlerInvoked === false
      && value.paymentCredentialParsed === false
      && value.settlementState === "not_attempted"
      && (value.paymentPresent === true || value.paymentPresent === false);
  }
  if (value.result === "application_failure") {
    return value.reason === "typed_application_failure"
      && value.applicationOutcome === "error"
      && value.handlerInvoked === true
      && value.paymentPresent === true
      && value.paymentCredentialParsed === true;
  }
  if (value.result === "protocol_discovery") {
    return value.reason === "jsonrpc_notification"
      && value.applicationOutcome === "not_run"
      && value.handlerInvoked === false
      && value.paymentPresent === false
      && value.paymentCredentialParsed === false
      && value.settlementState === "not_attempted";
  }
  if (value.result === "replay_success") {
    return value.reason === "typed_replay_success"
      && value.applicationOutcome === "replay"
      && value.handlerInvoked === false
      && value.paymentPresent === true
      && value.paymentCredentialParsed === true
      && value.settlementState === "succeeded";
  }
  if (value.result === "settlement_failure") {
    return value.reason === "typed_settlement_failure"
      && value.applicationOutcome === "success"
      && value.handlerInvoked === true
      && value.paymentPresent === true
      && value.paymentCredentialParsed === true
      && value.settlementState === "failed";
  }
  if (value.result === "telemetry_incomplete") {
    return (
      (value.reason === "verified_without_execution"
        && value.handlerInvoked === false
        && value.applicationOutcome === "not_run"
        && value.settlementState === "not_attempted")
      || (value.reason === "settlement_outcome_unknown"
        && value.handlerInvoked === true
        && value.applicationOutcome === "success"
        && value.settlementState === "unknown")
    ) && value.paymentPresent === true && value.paymentCredentialParsed === true;
  }
  return false;
}

function declaresMcpTypedSource(value) {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && value.v === 4
    && value.sourceContract === MCP_TYPED_COMMERCE_SOURCE,
  );
}

function canonicalMcpFacilitatorSettlement(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  try {
    const reference = typeof snapshot.transaction === "string" ? snapshot.transaction.toLowerCase() : "";
    if (!MCP_TYPED_TX.test(reference)) return null;
    const network = typeof snapshot.network === "string" ? snapshot.network.toLowerCase() : "";
    if (!MCP_TYPED_NETWORK.test(network)) return null;
    const amount = typeof snapshot.amount === "string" ? snapshot.amount : "";
    if (!MCP_TYPED_AMOUNT.test(amount)) return null;
    const currency = getAddress(snapshot.asset);
    const payee = getAddress(snapshot.payee);
    return {
      paymentProtocol: "x402",
      route: "/mcp",
      settlementAmountAtomic: amount,
      settlementCurrency: currency,
      settlementNetwork: network,
      settlementPayee: payee,
      settlementReference: reference,
    };
  } catch {
    return null;
  }
}

function validMcpTypedSettlementFacts(value) {
  if (value.result !== "paid_success" || value.settlementState !== "succeeded") return false;
  if (value.route !== "/mcp" || value.paymentProtocol !== "x402") return false;
  if (typeof value.settlementReference !== "string" || !MCP_TYPED_TX.test(value.settlementReference)) return false;
  if (typeof value.settlementNetwork !== "string" || !MCP_TYPED_NETWORK.test(value.settlementNetwork)) return false;
  if (typeof value.settlementAmountAtomic !== "string" || !MCP_TYPED_AMOUNT.test(value.settlementAmountAtomic)) return false;
  try {
    if (getAddress(value.settlementCurrency) !== value.settlementCurrency) return false;
    if (getAddress(value.settlementPayee) !== value.settlementPayee) return false;
  } catch {
    return false;
  }
  return value.chainTruth === false;
}

export function isCanonicalMcpTypedCommerceEvent(value) {
  const legacy = exactObjectKeys(value, MCP_TYPED_COMMERCE_KEYS);
  const attributed = exactObjectKeys(value, MCP_TYPED_ATTRIBUTED_COMMERCE_KEYS);
  const sourced = exactObjectKeys(value, MCP_TYPED_SOURCED_COMMERCE_KEYS);
  const attributedSourced = exactObjectKeys(value, MCP_TYPED_ATTRIBUTED_SOURCED_COMMERCE_KEYS);
  const settled = exactObjectKeys(value, MCP_TYPED_SETTLED_COMMERCE_KEYS);
  const attributedSettled = exactObjectKeys(value, MCP_TYPED_ATTRIBUTED_SETTLED_COMMERCE_KEYS);
  const sourcedSettled = exactObjectKeys(value, MCP_TYPED_SOURCED_SETTLED_COMMERCE_KEYS);
  const attributedSourcedSettled = exactObjectKeys(value, MCP_TYPED_ATTRIBUTED_SOURCED_SETTLED_COMMERCE_KEYS);
  const settledShape = settled || attributedSettled || sourcedSettled || attributedSourcedSettled;
  if (!legacy && !attributed && !sourced && !attributedSourced && !settledShape) return false;
  if (value.v !== 4) return false;
  if (value.sourceContract !== MCP_TYPED_COMMERCE_SOURCE) return false;
  if (eventTimestampMs(value) === null) return false;
  if (!isCanonicalEventId(value.id)) return false;
  if (value.authority !== MCP_TYPED_COMMERCE_AUTHORITY) return false;
  if (value.evidenceClass !== MCP_TYPED_COMMERCE_EVIDENCE_CLASS) return false;
  if (value.accounting !== false) return false;
  if (value.revenue !== false) return false;
  if (value.demand !== false) return false;
  if (value.independentUse !== false) return false;
  if (value.chainTruth !== false) return false;
  if (value.payerIdentity !== false) return false;
  if ((attributed || attributedSourced || attributedSettled || attributedSourcedSettled) && !isCanonicalMcpTypedAttribution(value.requestAttribution)) {
    return false;
  }
  if (
    (sourced || attributedSourced || sourcedSettled || attributedSourcedSettled)
    && (typeof value.declaredAgentDiscoverySource !== "string"
      || canonicalMcpTypedDeclaredSource(value.declaredAgentDiscoverySource)
        !== value.declaredAgentDiscoverySource)
  ) {
    return false;
  }
  if (settledShape && !validMcpTypedSettlementFacts(value)) return false;
  return isStoredMcpTypedDecisionFields(value);
}

export function adaptMcpTypedDecisionToCommerceEvent(decision, { id, ts, facilitatorSettlement } = {}) {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return null;
  const event = {
    v: 4,
    sourceContract: MCP_TYPED_COMMERCE_SOURCE,
    id: id ?? randomUUID(),
    ts: ts ?? new Date().toISOString(),
    authority: MCP_TYPED_COMMERCE_AUTHORITY,
    evidenceClass: MCP_TYPED_COMMERCE_EVIDENCE_CLASS,
    accounting: false,
    revenue: false,
    demand: false,
    independentUse: false,
    chainTruth: false,
    payerIdentity: false,
    action: decision.action,
    result: decision.result,
    reason: decision.reason,
    paymentPresent: decision.paymentPresent,
    paymentCredentialParsed: decision.paymentCredentialParsed,
    handlerInvoked: decision.handlerInvoked,
    applicationOutcome: decision.applicationOutcome,
    settlementState: decision.settlementState,
    binding: decision.binding && typeof decision.binding === "object"
      ? {
        tool: decision.binding.tool,
        productSku: decision.binding.productSku,
        resource: decision.binding.resource,
        issuedOfferDigest: decision.binding.issuedOfferDigest,
      }
      : null,
  };
  if (!isCanonicalMcpTypedCommerceEvent(event)) return null;
  if (event.result !== "paid_success" || event.settlementState !== "succeeded") return event;
  const facts = canonicalMcpFacilitatorSettlement(facilitatorSettlement);
  if (!facts) return event;
  const settledEvent = { ...event, ...facts };
  return isCanonicalMcpTypedCommerceEvent(settledEvent) ? settledEvent : event;
}

function summarizeMcpTypedView(events) {
  const byResult = Object.create(null);
  const byTool = Object.create(null);
  const byReason = Object.create(null);
  const byDeclaredSource = Object.create(null);
  let verifiedValidationRecords = 0;
  let unattributedTypedRecords = 0;
  for (const event of events) {
    const result = typeof event.result === "string" ? event.result : "invalid";
    byResult[result] = (byResult[result] || 0) + 1;
    const reason = typeof event.reason === "string" ? event.reason : "invalid_typed_outcome";
    byReason[reason] = (byReason[reason] || 0) + 1;
    const tool = event.binding?.tool;
    if (typeof tool === "string" && tool.length > 0) {
      byTool[tool] = (byTool[tool] || 0) + 1;
    }
    const declared = event.declaredAgentDiscoverySource;
    if (typeof declared === "string" && MCP_TYPED_DECLARED_SOURCE_LABELS.has(declared)) {
      byDeclaredSource[declared] = (byDeclaredSource[declared] || 0) + 1;
    }
    if (isCanonicalMcpTypedAttribution(event.requestAttribution)) verifiedValidationRecords += 1;
    else unattributedTypedRecords += 1;
  }
  return {
    sourceContract: MCP_TYPED_COMMERCE_SOURCE,
    schemaVersion: 4,
    parseableRecordCount: events.length,
    byResult,
    byTool,
    byReason,
    byDeclaredSource,
    verifiedValidationRecords,
    unattributedTypedRecords,
    policy: "Seller-declared typed MCP outcomes from the mounted producer. Optional caller-declared source labels are untrusted metadata on observed typed tool events. A verified internal-token validation marker is counted separately from unattributed typed rows. Neither is payer identity, chain truth, accounting, revenue, demand, independent use, or authorization.",
  };
}

function typedTimestampBounds(events) {
  let startMs = null;
  let startTs = null;
  let endMs = null;
  let endTs = null;
  for (const event of events) {
    const ms = eventTimestampMs(event);
    if (ms === null) continue;
    if (startMs === null || ms < startMs) {
      startMs = ms;
      startTs = event.ts;
    }
    if (endMs === null || ms > endMs) {
      endMs = ms;
      endTs = event.ts;
    }
  }
  return { startMs, startTs, endMs, endTs };
}

function typedFreshnessView({ latestTs, latestMs, generatedAtMs, maxAgeMs }) {
  if (latestTs === null || latestMs === null) {
    return {
      latestObservationAt: null,
      ageMs: 0,
      maxAgeMs,
      status: "no_observations",
    };
  }
  const ageMs = Math.max(0, generatedAtMs - latestMs);
  return {
    latestObservationAt: latestTs,
    ageMs,
    maxAgeMs,
    status: ageMs <= maxAgeMs ? "fresh" : "stale",
  };
}

function describeMcpTypedSourceCoverage({
  generatedAtMs,
  requestedWindowDays,
  retainedTypedEvents,
  currentRead,
  rotatedRead,
  mcpTypedSinceMs,
  mcpTypedFreshnessMaxAgeMs,
} = {}) {
  const safeDays = Math.max(1, Math.min(365, Number(requestedWindowDays) || 90));
  const requestedWindowStartMs = generatedAtMs - safeDays * DAY_MS;
  const eligibleTypedEvents = [];
  let futureTypedCount = 0;
  for (const event of retainedTypedEvents || []) {
    const ms = eventTimestampMs(event);
    if (ms === null) continue;
    if (ms > generatedAtMs) {
      futureTypedCount += 1;
      continue;
    }
    eligibleTypedEvents.push(event);
  }
  const bounds = typedTimestampBounds(eligibleTypedEvents);
  const typedUnusable = (currentRead?.mcpTypedUnusableRecordCount || 0)
    + (rotatedRead?.mcpTypedUnusableRecordCount || 0);
  const integrityStatus = typedUnusable > 0
    ? COMMERCE_INTEGRITY_UNUSABLE_RECORDS
    : futureTypedCount > 0
      ? COMMERCE_INTEGRITY_SOURCE_LOCAL_DRIFT
      : COMMERCE_INTEGRITY_OK;
  const baselineDeclaredAtOrBeforeStart = Number.isFinite(mcpTypedSinceMs)
    && mcpTypedSinceMs <= requestedWindowStartMs;
  const evidenceReachesRequestedStart = bounds.startMs !== null
    && bounds.startMs <= requestedWindowStartMs;
  const complete = integrityStatus === COMMERCE_INTEGRITY_OK
    && baselineDeclaredAtOrBeforeStart
    && evidenceReachesRequestedStart;
  return {
    requestedWindowStart: new Date(requestedWindowStartMs).toISOString(),
    requestedWindowEnd: new Date(generatedAtMs).toISOString(),
    retainedObservationStart: bounds.startTs,
    retainedObservationEnd: bounds.endTs,
    requestedWindowComplete: complete,
    requestedWindowCoverage: complete
      ? COMMERCE_COVERAGE_COMPLETE
      : COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
    freshness: typedFreshnessView({
      latestTs: bounds.endTs,
      latestMs: bounds.endMs,
      generatedAtMs,
      maxAgeMs: mcpTypedFreshnessMaxAgeMs,
    }),
    integrity: {
      status: integrityStatus,
      currentFile: {
        filePresent: currentRead?.filePresent === true,
        parseableRecordCount: currentRead?.mcpTypedEvents?.length || 0,
        unusableRecordCount: currentRead?.mcpTypedUnusableRecordCount || 0,
      },
      rotatedFile: {
        filePresent: rotatedRead?.filePresent === true,
        parseableRecordCount: rotatedRead?.mcpTypedEvents?.length || 0,
        unusableRecordCount: rotatedRead?.mcpTypedUnusableRecordCount || 0,
      },
    },
  };
}

function utcDayStartMs(ms) {
  return Date.parse(`${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`);
}

function finiteMs(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? null : value;
}

function maxDefinedMs(...values) {
  const numbers = values.map(finiteMs).filter((value) => value !== null);
  return numbers.length ? Math.max(...numbers) : null;
}

function parseBaselineSpec(value) {
  if (value === null || value === undefined) {
    return { declaredMs: null, cutoffMs: null, components: null };
  }
  if (typeof value === "number") {
    return { declaredMs: finiteMs(value), cutoffMs: null, components: null };
  }
  if (typeof value === "object") {
    const components = value.components && typeof value.components === "object" && !Array.isArray(value.components)
      ? value.components
      : null;
    return {
      declaredMs: finiteMs(value.declaredMs ?? value.baselineMs),
      cutoffMs: finiteMs(value.cutoffMs),
      components,
    };
  }
  return { declaredMs: null, cutoffMs: null, components: null };
}

function metricCoverageView(status, declaredMs, extra = {}) {
  return {
    baseline: declaredMs === null ? null : new Date(declaredMs).toISOString(),
    observationStart: status.observationStart,
    complete: status.complete,
    coverage: status.coverage,
    ...extra,
  };
}

function componentCoverageViews(componentsSpec, context) {
  if (!componentsSpec) return null;
  const components = Object.create(null);
  for (const [name, spec] of Object.entries(componentsSpec)) {
    const parsed = parseBaselineSpec(spec);
    components[name] = metricCoverageView(
      metricCoverageStatus({
        ...context,
        baselineMs: parsed.declaredMs,
        cutoffMs: parsed.cutoffMs,
      }),
      parsed.declaredMs,
    );
  }
  return components;
}

function mixedMetricCoverageView({ status, declaredMs, components, integrityOk }) {
  const view = metricCoverageView(status, declaredMs);
  if (!components) return view;
  const componentList = Object.values(components);
  const observationStarts = new Set(componentList.map((component) => component.observationStart));
  const allComplete = integrityOk === true
    && componentList.every((component) => component.complete === true);
  if (!allComplete || observationStarts.size !== 1) {
    view.complete = false;
    view.coverage = COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW;
  }
  view.components = components;
  return view;
}

function fileIntegrityView({ filePresent, parseableRecordCount, unusableRecordCount }) {
  return {
    present: filePresent === true,
    parseableRecordCount: Number(parseableRecordCount) || 0,
    unusableRecordCount: Number(unusableRecordCount) || 0,
  };
}

export function conservativeRetainedUtcBounds({
  retainedObservationStartMs,
  retainedObservationEndMs,
} = {}) {
  if (!Number.isFinite(retainedObservationStartMs) || !Number.isFinite(retainedObservationEndMs)) {
    return {
      retainedObservationStartUtcDay: null,
      retainedObservationEndUtcDay: null,
      retainedDurationWholeDays: null,
    };
  }
  const startDayStartMs = utcDayStartMs(retainedObservationStartMs);
  const firstCompleteDayStartMs = retainedObservationStartMs === startDayStartMs
    ? startDayStartMs
    : startDayStartMs + DAY_MS;
  const endDayStartMs = utcDayStartMs(retainedObservationEndMs);
  const lastCompleteDayStartMs = endDayStartMs - DAY_MS;
  if (firstCompleteDayStartMs > lastCompleteDayStartMs) {
    return {
      retainedObservationStartUtcDay: null,
      retainedObservationEndUtcDay: null,
      retainedDurationWholeDays: 0,
    };
  }
  return {
    retainedObservationStartUtcDay: new Date(firstCompleteDayStartMs).toISOString().slice(0, 10),
    retainedObservationEndUtcDay: new Date(lastCompleteDayStartMs).toISOString().slice(0, 10),
    retainedDurationWholeDays: Math.floor((lastCompleteDayStartMs - firstCompleteDayStartMs) / DAY_MS) + 1,
  };
}

export function metricCoverageStatus({
  generatedAtMs,
  requestedWindowStartMs,
  retainedObservationStartMs,
  baselineMs = null,
  cutoffMs = null,
  integrityOk = true,
} = {}) {
  const observationStartMs = maxDefinedMs(requestedWindowStartMs, baselineMs, cutoffMs);
  const observationStart = new Date(observationStartMs).toISOString();
  if (!integrityOk) {
    return {
      complete: false,
      coverage: COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
      observationStart,
    };
  }
  if (observationStartMs > generatedAtMs) {
    return {
      complete: true,
      coverage: COMMERCE_COVERAGE_COMPLETE,
      observationStart,
    };
  }
  if (retainedObservationStartMs === null || retainedObservationStartMs === undefined) {
    return {
      complete: false,
      coverage: COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
      observationStart,
    };
  }
  const complete = retainedObservationStartMs <= observationStartMs;
  return {
    complete,
    coverage: complete ? COMMERCE_COVERAGE_COMPLETE : COMMERCE_COVERAGE_UNKNOWN_FOR_FULL_WINDOW,
    observationStart,
  };
}

export function describeRetentionCoverage({
  generatedAtMs,
  requestedWindowDays,
  retainedObservationStartMs,
  retainedObservationEndMs,
  retainedParseableEventCount = 0,
  baselines = {},
  integrity = {},
} = {}) {
  const safeDays = Math.max(1, Math.min(365, Number(requestedWindowDays) || 90));
  const requestedWindowStartMs = generatedAtMs - safeDays * DAY_MS;
  const currentFile = fileIntegrityView(integrity.currentFile || {});
  const rotatedFile = fileIntegrityView(integrity.rotatedFile || {});
  const older = integrity.olderSegments || null;
  const olderUnusable = Number(older?.unusableRecordCount) || 0;
  const retentionDrift = Number(integrity.futureRecordCount) > 0
    || integrity.capacityWithheld === true
    || integrity.gap === true
    || integrity.unsafeSegment === true;
  const integrityStatus = currentFile.unusableRecordCount > 0
    || rotatedFile.unusableRecordCount > 0
    || olderUnusable > 0
    ? COMMERCE_INTEGRITY_UNUSABLE_RECORDS
    : retentionDrift
      ? COMMERCE_INTEGRITY_SOURCE_LOCAL_DRIFT
      : COMMERCE_INTEGRITY_OK;
  const integrityOk = integrityStatus === COMMERCE_INTEGRITY_OK;
  const requested = metricCoverageStatus({
    generatedAtMs,
    requestedWindowStartMs,
    retainedObservationStartMs,
    baselineMs: null,
    integrityOk,
  });
  const metrics = Object.create(null);
  const metricContext = {
    generatedAtMs,
    requestedWindowStartMs,
    retainedObservationStartMs,
    integrityOk,
  };
  for (const [name, spec] of Object.entries(baselines)) {
    const { declaredMs, cutoffMs, components: componentsSpec } = parseBaselineSpec(spec);
    const status = metricCoverageStatus({
      ...metricContext,
      baselineMs: declaredMs,
      cutoffMs,
    });
    metrics[name] = mixedMetricCoverageView({
      status,
      declaredMs,
      components: componentCoverageViews(componentsSpec, metricContext),
      integrityOk,
    });
  }
  const coarse = conservativeRetainedUtcBounds({
    retainedObservationStartMs,
    retainedObservationEndMs,
  });
  return {
    requestedWindowDays: safeDays,
    requestedWindowStart: new Date(requestedWindowStartMs).toISOString(),
    requestedWindowEnd: new Date(generatedAtMs).toISOString(),
    requestedWindowComplete: requested.complete,
    requestedWindowCoverage: requested.coverage,
    retainedParseableEventCount,
    integrityStatus,
    integrity: {
      status: integrityStatus,
      currentFile,
      rotatedFile,
      ...(older ? {
        olderSegments: {
          fileCount: Number(older.fileCount) || 0,
          presentCount: Number(older.presentCount) || 0,
          parseableRecordCount: Number(older.parseableRecordCount) || 0,
          unusableRecordCount: olderUnusable,
        },
      } : {}),
      ...(Number(integrity.futureRecordCount) > 0
        ? { futureRecordCount: Number(integrity.futureRecordCount) }
        : {}),
    },
    ...(integrity.prospectiveTail ? { prospectiveTail: integrity.prospectiveTail } : {}),
    ...coarse,
    metrics,
  };
}

export async function drainCommerceTelemetryForShutdown({
  typedTelemetryLifecycle = null,
  commerceTelemetry,
  timeoutMs,
} = {}) {
  if (typedTelemetryLifecycle != null) {
    if (typeof typedTelemetryLifecycle.shutdown !== "function") {
      throw new Error("typed telemetry lifecycle shutdown is required");
    }
    const state = await typedTelemetryLifecycle.shutdown({ timeoutMs });
    if (state?.drained !== true || state?.pending !== 0) {
      throw new Error("typed telemetry lifecycle did not drain");
    }
  }
  if (typeof commerceTelemetry?.flush !== "function") {
    throw new Error("commerce telemetry writer flush is required");
  }
  await commerceTelemetry.flush();
}

function lineageEventRow(event) {
  const referenceText = String(event?.settlementReference || "");
  const amountText = event?.settlementAmountAtomic;
  return {
    reference: TRANSACTION_HASH_PATTERN.test(referenceText) ? referenceText.toLowerCase() : null,
    route: typeof event?.route === "string" && event.route.length > 0 ? event.route : null,
    protocol: typeof event?.paymentProtocol === "string" && event.paymentProtocol.length > 0
      ? event.paymentProtocol
      : null,
    amountAtomic: typeof amountText === "string" && /^\d+$/.test(amountText) ? amountText : null,
    timestamp: typeof event?.ts === "string" && Number.isFinite(Date.parse(event.ts)) ? event.ts : null,
    discoverySourceKind: typeof event?.discoverySourceKind === "string" ? event.discoverySourceKind : null,
  };
}

export function createCommerceTelemetry({
  dataDir = process.env.COMMERCE_DATA_DIR || path.join(process.cwd(), "data"),
  secret = process.env.COMMERCE_ACTOR_SECRET || randomBytes(32).toString("hex"),
  internalToken = process.env.COMMERCE_INTERNAL_TOKEN || "",
  externalSince = process.env.COMMERCE_EXTERNAL_SINCE || "",
  agentDiscoverySince = process.env.COMMERCE_AGENT_DISCOVERY_SINCE || "",
  agentSourceDetailSince = process.env.COMMERCE_AGENT_SOURCE_DETAIL_SINCE || "",
  mcpTransportProbeSince = process.env.COMMERCE_MCP_TRANSPORT_PROBE_SINCE || "2026-08-09T18:56:00.000Z",
  credentialAttemptSince = process.env.COMMERCE_CREDENTIAL_ATTEMPT_SINCE || "",
  settlementEvidenceSince = process.env.COMMERCE_SETTLEMENT_EVIDENCE_SINCE || "",
  requestConstructionSince = process.env.COMMERCE_REQUEST_CONSTRUCTION_SINCE || "2026-08-13T16:25:03.766Z",
  payerClasses = process.env.COMMERCE_PAYER_CLASSES || "",
  maxBytes = 5 * 1024 * 1024,
  rareMaxBytes = DEFAULT_RARE_FUNNEL_MAX_BYTES,
  writerProcessCount = 1,
  mcpTypedSince = process.env.COMMERCE_MCP_TYPED_SINCE || "",
  mcpTypedFreshnessMaxAgeMs = 900_000,
  retentionSegments,
  aggregateMaxBytes,
  maxAgeMs,
  attributionIngress = createAttributionIngress(),
} = {}) {
  const actorEpoch = createHmac("sha256", secret).update("samedaydesk.actor-epoch.v1").digest("hex").slice(0, 24);
  if (!Number.isSafeInteger(writerProcessCount) || writerProcessCount !== 1) {
    throw new Error("commerce telemetry supports exactly one writer process; writerProcessCount must be the safe integer 1 until cross-process coordination exists");
  }
  try {
    bindMerchantHttpDeliveryContracts();
  } catch {
    // Observational bind must not block commerce telemetry.
  }
  const typedFreshnessMaxAgeMs = Number.isSafeInteger(mcpTypedFreshnessMaxAgeMs) && mcpTypedFreshnessMaxAgeMs >= 0
    ? mcpTypedFreshnessMaxAgeMs
    : 900_000;
  const boundedRareMaxBytes = Number.isSafeInteger(rareMaxBytes) && rareMaxBytes > 0
    ? rareMaxBytes
    : DEFAULT_RARE_FUNNEL_MAX_BYTES;
  const retention = resolveProspectiveRetention({
    maxBytes,
    retentionSegments,
    aggregateMaxBytes,
    maxAgeMs,
  });
  const writerGate = Object.freeze({
    mode: "single_process_only",
    configuredProcesses: 1,
    crossProcessSafe: false,
  });
  const segmentPaths = Array.from({ length: retention.segmentCount }, (_, index) => (
    path.join(dataDir, attemptSegmentName(index))
  ));
  const currentPath = segmentPaths[0];
  const rotatedPath = segmentPaths[1];
  const paidEvidencePath = path.join(dataDir, "commerce-paid-success-evidence.ndjson");
  const httpDeliveryEvidencePath = path.join(dataDir, VALIDATION_FILENAME);
  const mcpToolDeliveryPath = path.join(dataDir, MCP_DELIVERY_FILENAME);
  const rareFunnelPath = path.join(dataDir, "commerce-rare-funnel-evidence.ndjson");
  const rareFunnelRotatedPath = path.join(dataDir, "commerce-rare-funnel-evidence.1.ndjson");
  const outcomeBinding = createForwardOutcomeWriter({ dataDir, maxBytes, internalToken });
  const causalEvents = new WeakMap();

  function rememberCausalCommerceEvent(res) {
    if (!res || typeof res !== "object") return null;
    const existing = causalEvents.get(res);
    if (existing) return existing;
    const id = randomUUID();
    const entry = { id, proof: sealCausalCommerceEvent(id, internalToken), enqueued: false };
    causalEvents.set(res, entry);
    return entry;
  }

  function causalCommerceEventProof(res) {
    const entry = res && typeof res === "object" ? causalEvents.get(res) : null;
    return typeof entry?.proof === "string" ? entry.proof : null;
  }
  function causalCommerceTaskBinding(res) {
    return causalEvents.get(res)?.taskRefRecord || null;
  }
  const parsedExternalSince = Date.parse(externalSince);
  const externalSinceMs = Number.isFinite(parsedExternalSince) ? parsedExternalSince : null;
  const parsedAgentDiscoverySince = Date.parse(agentDiscoverySince);
  const agentDiscoverySinceMs = Number.isFinite(parsedAgentDiscoverySince)
    ? parsedAgentDiscoverySince
    : null;
  const parsedAgentSourceDetailSince = Date.parse(agentSourceDetailSince);
  const agentSourceDetailSinceMs = Number.isFinite(parsedAgentSourceDetailSince)
    ? parsedAgentSourceDetailSince
    : null;
  const parsedMcpTransportProbeSince = Date.parse(mcpTransportProbeSince);
  const mcpTransportProbeSinceMs = Number.isFinite(parsedMcpTransportProbeSince)
    ? parsedMcpTransportProbeSince
    : null;
  const parsedCredentialAttemptSince = Date.parse(credentialAttemptSince);
  const credentialAttemptSinceMs = Number.isFinite(parsedCredentialAttemptSince)
    ? parsedCredentialAttemptSince
    : null;
  const parsedSettlementEvidenceSince = Date.parse(settlementEvidenceSince);
  const settlementEvidenceSinceMs = Number.isFinite(parsedSettlementEvidenceSince)
    ? parsedSettlementEvidenceSince
    : null;
  const parsedRequestConstructionSince = Date.parse(requestConstructionSince);
  const requestConstructionSinceMs = Number.isFinite(parsedRequestConstructionSince)
    ? parsedRequestConstructionSince
    : null;
  const parsedMcpTypedSince = Date.parse(mcpTypedSince);
  const mcpTypedSinceMs = Number.isFinite(parsedMcpTypedSince) ? parsedMcpTypedSince : null;
  const normalizedPayerClasses = normalizeCommercePayerClasses(payerClasses);
  const paymentClassByActor = new Map([...normalizedPayerClasses].map(([address, paymentClass]) => [
    createHmac("sha256", secret).update(`payer:${address}`).digest("hex").slice(0, 24),
    paymentClass,
  ]));
  let queue = Promise.resolve();
  let writerFailure = null;

  function mcpTypedAttributionForRequest(req) {
    const headers = req?.headers || {};
    const suppliedInternal = headerValue(headers, "x-samedaydesk-internal");
    const marker = headerValue(headers, "x-samedaydesk-validation-marker");
    if (
      typeof internalToken !== "string"
      || Buffer.byteLength(internalToken, "utf8") < 32
      || !safeEqual(suppliedInternal, internalToken)
    ) {
      return null;
    }
    const markerDigest = digestMcpTypedAttributionMarker(marker);
    if (!markerDigest) return null;
    const attribution = {
      schemaVersion: MCP_TYPED_ATTRIBUTION_SCHEMA,
      classification: "validation",
      evidence: "internal_token",
      markerDigest,
    };
    return Object.freeze({
      ...attribution,
      proof: mcpTypedAttributionProof(attribution, secret),
    });
  }

  function mcpTypedDeclaredSourceForRequest(req) {
    try {
      const raw = req?.headers?.["x-samedaydesk-agent-source"];
      if (typeof raw !== "string") return null;
      return classifyDeclaredAgentDiscoverySource(raw);
    } catch {
      return null;
    }
  }

  function enqueueExclusive(work) {
    const run = queue.then(() => admitCommerceJournal(dataDir, work));
    queue = run.then(
      () => undefined,
      (error) => {
        writerFailure ||= error instanceof Error ? error : new Error(String(error));
        noteJournalFault(dataDir, ["attempts", "paid_success", "http_validation", "mcp_delivery"]);
      },
    );
    return run;
  }

  async function flush() {
    // The queue snapshot stays the commerce-event durability boundary.
    // Already-started continuation measurement is drained afterwards, still
    // outside this queue, so a late journal create cannot outlive flush.
    await queue;
    await drainJournalObservations(dataDir);
    if (writerFailure) throw writerFailure;
  }

  async function assertSafeAttemptSegment(filePath) {
    const entry = await ownedAttemptEntry(filePath);
    if (entry && entryIsUnsafe(entry)) throw new Error("unsafe commerce journal file");
    return entry;
  }

  async function dropSegmentsProvenOlderThan(cutoffMs) {
    for (let index = segmentPaths.length - 1; index >= 1; index -= 1) {
      const filePath = segmentPaths[index];
      const read = await readOwnedAttemptSegment(filePath, internalToken, retention.readCapBytes);
      if (!read.filePresent) continue;
      // A segment we cannot prove is entirely older stays. Deleting it would
      // either follow an unsafe node or invent a gap in front of a newer one.
      if (read.unsafe || read.oversized || read.unstable || read.unusableRecordCount > 0 || read.newestRetainedMs === null) break;
      if (read.newestRetainedMs > cutoffMs) break;
      await assertSafeAttemptSegment(filePath);
      await unlink(filePath);
    }
  }

  async function rotateAttemptSegments() {
    const present = [];
    for (const filePath of segmentPaths) present.push(await assertSafeAttemptSegment(filePath));
    const oldest = segmentPaths[segmentPaths.length - 1];
    if (present[present.length - 1]) await unlink(oldest);
    for (let index = segmentPaths.length - 2; index >= 0; index -= 1) {
      if (!present[index]) continue;
      await rename(segmentPaths[index], segmentPaths[index + 1]);
    }
    noteJournalRotation(dataDir, "attempts");
    await dropSegmentsProvenOlderThan(Date.now() - retention.maxAgeMs);
  }

  async function appendEvent(event) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700).catch(() => {});
    const currentEntry = await assertSafeAttemptSegment(currentPath);
    if (currentEntry && currentEntry.size >= retention.segmentMaxBytes) await rotateAttemptSegments();
    const handle = await open(currentPath, journalFs.O_WRONLY | journalFs.O_CREAT | journalFs.O_APPEND | journalFs.O_NOFOLLOW | journalFs.O_NONBLOCK, 0o600);
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.uid !== process.getuid() || current.nlink !== 1) throw new Error("unsafe commerce journal file");
      await handle.appendFile(`${JSON.stringify(event)}\n`, { encoding: "utf8" });
      noteJournalWrite(dataDir, "attempts", event);
      await handle.chmod(0o600).catch(() => {});
    } finally { await handle.close(); }
  }

  async function appendPaidSuccessEvidence(evidence) {
    if (!isCanonicalPaidSuccessEvidence(evidence)) return;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700).catch(() => {});
    await appendFile(paidEvidencePath, `${JSON.stringify(evidence)}\n`, { encoding: "utf8", mode: 0o600 });
    noteJournalWrite(dataDir, "paid_success", evidence);
    await chmod(paidEvidencePath, 0o600).catch(() => {});
  }

  async function appendRareFunnelEvidence(evidence) {
    if (!isCanonicalRareFunnelEvidence(evidence)) return;
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700).catch(() => {});
    const size = await stat(rareFunnelPath).then((entry) => entry.size).catch(() => 0);
    if (size >= boundedRareMaxBytes) {
      await unlink(rareFunnelRotatedPath).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
      await rename(rareFunnelPath, rareFunnelRotatedPath).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    }
    await appendFile(rareFunnelPath, `${JSON.stringify(evidence)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(rareFunnelPath, 0o600).catch(() => {});
  }

  function enqueue(event, evidence = null, httpDeliveryRecord = null, forwardRecords = null, taskRefRecord = null) {
    const ownedEvidence = evidence === null ? null : canonicalPaidSuccessEvidence(evidence);
    const rareEvidence = rareFunnelEvidenceFromHttpEvent(event);
    const ownedForward = Array.isArray(forwardRecords) ? forwardRecords : null;
    const ownedTaskRef = taskRefRecord && typeof taskRefRecord === "object" ? taskRefRecord : null;
    enqueueExclusive(async () => {
      await appendEvent(event);
      if (ownedEvidence) await appendPaidSuccessEvidence(ownedEvidence);
      if (rareEvidence) await appendRareFunnelEvidence(rareEvidence);
      if (httpDeliveryRecord) {
        try {
          await openStore(dataDir).appendValidation(httpDeliveryRecord);
        } catch {
          noteJournalFault(dataDir, ["http_validation"]);
          // Observational HTTP delivery rows must not fail paid-success writes.
        }
      }
      if (ownedForward?.length) {
        try {
          const written = await outcomeBinding.appendRecords(ownedForward);
          if (written?.accepted === false && written.reason !== "duplicate") noteJournalFault(dataDir, ["forward"]);
        } catch {
          noteJournalFault(dataDir, ["forward"]);
          // Forward evidence must not fail the commerce event write.
        }
      }
      if (ownedTaskRef) {
        try {
          const written = await outcomeBinding.appendTaskRef(ownedTaskRef);
          if (written?.accepted === false && written.reason !== "duplicate") noteJournalFault(dataDir, ["task_refs"]);
        } catch {
          noteJournalFault(dataDir, ["task_refs"]);
          // A task link must not fail the commerce event, replay payment, or rewrite older evidence.
        }
      }
    }).catch((error) => {
      console.error(`commerce telemetry write failed: ${error.message}`);
    });
  }

  function observeBound(work) {
    return enqueueExclusive(async () => {
      try {
        return await work();
      } catch {
        return { accepted: false, reason: "writer_error", eventId: null };
      }
    });
  }

  function appendMcpTypedDecision(decision, attestedAttribution = null, declaredSource = null, toolDelivery = null, facilitatorSettlement = null) {
    // Adapt, validate, and copy synchronously before any queue scheduling, so
    // the queued closure owns the canonical event and later caller mutation of
    // the original decision cannot alter, relabel, or add to the stored row.
    // Adapting a hostile decision (root Proxy trap, throwing accessor,
    // revoked Proxy) fails closed to the same owned null event as ordinary
    // invalid input: the writer Promise is always returned, the failure and
    // its text never escape, and the no-op still occupies its queue slot so
    // writer ordering and flush semantics are unchanged.
    let event = null;
    try {
      event = adaptMcpTypedDecisionToCommerceEvent(decision, { facilitatorSettlement });
    } catch {
      event = null;
    }
    if (event) {
      const baseEvent = event;
      let requestAttribution = null;
      let declaredAgentDiscoverySource = null;
      try {
        requestAttribution = verifyMcpTypedAttribution(attestedAttribution, secret);
      } catch {
        requestAttribution = null;
      }
      try {
        declaredAgentDiscoverySource = canonicalMcpTypedDeclaredSource(declaredSource);
      } catch {
        declaredAgentDiscoverySource = null;
      }
      if (requestAttribution || declaredAgentDiscoverySource) {
        const merged = {
          ...baseEvent,
          ...(requestAttribution ? { requestAttribution } : {}),
          ...(declaredAgentDiscoverySource ? { declaredAgentDiscoverySource } : {}),
        };
        event = isCanonicalMcpTypedCommerceEvent(merged) ? merged : baseEvent;
      }
    }
    let mcpDeliveryRecord = null;
    if (event && toolDelivery) {
      try {
        bindMerchantHttpDeliveryContracts();
        mcpDeliveryRecord = recordFromObservedMcpDelivery({
          observation: toolDelivery,
          settlementState: event.settlementState,
          paidEvidenceId: event.id,
          settlementClass: httpDeliverySettlementClass(),
        });
      } catch {
        mcpDeliveryRecord = null;
      }
    }
    return enqueueExclusive(async () => {
      if (!event) return;
      await appendEvent(event);
      const rareEvidence = rareFunnelEvidenceFromMcpTypedEvent(event);
      if (rareEvidence) await appendRareFunnelEvidence(rareEvidence);
      if (mcpDeliveryRecord) {
        try {
          await openStore(dataDir).appendMcpDelivery(mcpDeliveryRecord);
        } catch {
          noteJournalFault(dataDir, ["mcp_delivery"]);
          // Observational MCP delivery rows must not fail the typed commerce event.
        }
      }
    }).catch((error) => {
      console.error(`commerce telemetry write failed: ${error.message}`);
    });
  }

  function mcpFunnelObserver(req, attestedAttribution) {
    const declared = classifyAgentDiscoverySource(headerValue(req.headers, "user-agent"));
    const origin = commerceOriginClass(req, internalToken, declared, false);
    const validation = Boolean(verifyMcpTypedAttribution(attestedAttribution, secret));
    return (exchange) => {
      if (exchange === null) return;
      const row = mcpFunnelRow(exchange, origin, validation, new Date().toISOString());
      if (row) enqueueExclusive(() => appendEvent(row)).catch(() => {});
    };
  }

  // Registration is process-local: a restart never backdates transport coverage.
  const pageChangeCapture = new Map();
  function freePageChangeObserver(transport, options = {}) {
    if (transport !== "http" && transport !== "mcp") throw new Error("unsupported free page-change transport");
    const requestedRoute = options && typeof options === "object" ? options.route : undefined;
    let route;
    let outcomeTransport;
    let captureKey;
    if (requestedRoute === undefined) {
      route = transport === "http" ? "/recipes/page-change" : "/mcp";
      outcomeTransport = transport;
      captureKey = transport;
    } else if (transport === "mcp" && requestedRoute === "/mcp/page-change") {
      // Separate from the paid catalog observer, which records route /mcp.
      route = "/mcp/page-change";
      outcomeTransport = "page-change-mcp";
      captureKey = "page-change-mcp";
    } else {
      throw new Error("unsupported free page-change route");
    }
    if (!pageChangeCapture.has(captureKey)) pageChangeCapture.set(captureKey, new Date().toISOString());
    return function begin(req, res) {
      const startedAt = Date.now();
      const headers = req?.headers || {};
      const userAgent = headerValue(headers, "user-agent");
      const sourceSplit = classifyCommerceDiscoverySourceSplit({
        declaredHeader: classifyDeclaredAgentDiscoverySource(headerValue(headers, "x-samedaydesk-agent-source")),
        receiptReferral: false,
        observed: classifyAgentDiscoverySource(userAgent),
      });
      const originClass = commerceOriginClass(req, internalToken, sourceSplit.agentDiscoverySource, false);
      const actor = createHmac("sha256", secret)
        .update(`${req.ip || req.socket?.remoteAddress || "unknown"}|${userAgent}`).digest("hex").slice(0, 24);
      let outcome = "refused";
      let evidenceCode;
      let recorded = false;
      const record = (closed = false) => {
        if (recorded) return;
        recorded = true;
        const finalOutcome = closed ? "aborted" : outcome;
        // Normalize against the outcome that is actually stored. A close that
        // wins without a compatible reason is transport/aborted, not the
        // caller's last string. Success outcomes store no refusal.
        const prior = pageChangeRefusalFromCode(finalOutcome, evidenceCode, outcomeTransport);
        const refusal = closed
          ? (prior || pageChangeRefusalFromCode("aborted", "client_closed", outcomeTransport))
          : prior;
        const event = {
          v: 3, id: randomUUID(), ts: new Date().toISOString(), actor, actorEpoch, originClass,
          agentDiscoverySource: sourceSplit.agentDiscoverySource,
          declaredAgentDiscoverySource: sourceSplit.declaredAgentDiscoverySource,
          observedAgentDiscoverySource: sourceSplit.observedAgentDiscoverySource,
          discoverySourceKind: sourceSplit.discoverySourceKind,
          method: "POST", route,
          matched: true, kind: "free", queryKeys: [],
          requestConstruction: "not_measured", requestConstructionRequiredKeyCount: 0,
          paymentPresent: false, paymentCredentialParsed: false, paymentProtocol: null,
          paymentFailureCode: null, paymentFailureEvidence: null, protocolsOffered: [], replayed: false,
          paymentActor: null, paymentIdentifier: null, settlementReference: null,
          settlementAmountAtomic: null, settlementNetwork: null, settlementCurrency: null,
          status: Number(res.statusCode || 200), result: "request", durationMs: Math.max(0, Date.now() - startedAt),
          pageChangeOutcome: { v: 1, transport: outcomeTransport, outcome: finalOutcome },
          ...(refusal ? { pageChangeRefusal: refusal } : {}),
        };
        if (!isCanonicalCommerceEvent(event)) return;
        enqueueExclusive(() => appendEvent(event)).catch(() => {});
      };
      const onFinish = () => { try { record(); } catch { /* Observational only. */ } };
      const onClose = () => { try { record(true); } catch { /* Observational only. */ } };
      res.once("finish", onFinish);
      res.once("close", onClose);
      return (observed, code) => {
        // Protocol methods that are not comparisons must not become refusals.
        if (observed === "omit") {
          if (recorded) return;
          recorded = true;
          res.removeListener("finish", onFinish);
          res.removeListener("close", onClose);
          return;
        }
        if (PAGE_CHANGE_OUTCOMES.has(observed)) {
          outcome = observed;
          evidenceCode = code;
        }
      };
    };
  }

  let extractionTrialCaptureStartedAt = null;
  function extractionTrialObserver() {
    extractionTrialCaptureStartedAt ||= new Date().toISOString();
    return function begin(req, res, trialOperation, trialTransport) {
      const transport = normalizeExtractionTrialTransport(trialTransport);
      const startedAt = Date.now();
      const headers = req.headers || {};
      const sourceSplit = classifyCommerceDiscoverySourceSplit({
        declaredHeader: classifyDeclaredAgentDiscoverySource(headerValue(headers, "x-samedaydesk-agent-source")),
        receiptReferral: false,
        observed: classifyAgentDiscoverySource(headerValue(headers, "user-agent")),
      });
      const originClass = commerceOriginClass(req, internalToken, sourceSplit.agentDiscoverySource, false);
      // Aggregate-only identity: deliberately independent of IP, UA and input.
      const actor = createHmac("sha256", secret).update("extraction-trial-aggregate").digest("hex").slice(0, 24);
      let outcome = "refused", reason = null, ended = false, admitted = false;
      const append = (phase, status, metadata = null) => {
        const safeReason = normalizeExtractionTrialReason(phase, metadata);
        const event = {
          v: 3, id: randomUUID(), ts: new Date().toISOString(), actor, actorEpoch, originClass,
          ...sourceSplit,
          method: req.method, route: "/trial/extract", matched: true, kind: "free", queryKeys: [],
          requestConstruction: "not_measured", requestConstructionRequiredKeyCount: 0,
          paymentPresent: false, paymentCredentialParsed: false, paymentProtocol: null,
          paymentFailureCode: null, paymentFailureEvidence: null, protocolsOffered: [], replayed: false,
          paymentActor: null, paymentIdentifier: null, settlementReference: null,
          settlementAmountAtomic: null, settlementNetwork: null, settlementCurrency: null,
          status, result: "request", durationMs: Math.max(0, Date.now() - startedAt),
          extractionTrialOutcome: { v: 1, outcome: phase },
          ...(transport ? { extractionTrialTransport: transport } : {}),
          ...(normalizeExtractionTrialOperation(trialOperation) ? { extractionTrialOperation: trialOperation } : {}),
          ...(safeReason ? { extractionTrialReason: safeReason } : {}),
        };
        if (isCanonicalCommerceEvent(event)) enqueueExclusive(() => appendEvent(event)).catch(() => {});
      };
      res.once("finish", () => {
        if (ended) return;
        ended = true; append(outcome, Number(res.statusCode || 200), reason);
      });
      res.once("close", () => {
        if (ended) return;
        ended = true; append(req.method === "POST" ? "unknown_response" : "refused", Number(res.statusCode || 200));
      });
      return (observed, metadata) => {
        if (observed === "admitted" && !admitted) { admitted = true; append("admitted", 200); }
        else if (!ended && TRIAL_OUTCOMES.has(observed) && observed !== "admitted") {
          outcome = observed;
          reason = (observed === "failed" && !admitted) || (observed === "refused" && admitted)
            ? null : normalizeExtractionTrialReason(observed, metadata);
        }
      };
    };
  }

  function middleware(req, res, next) {
    const route = classifyCommerceRoute(req.path || req.url);
    if (route.kind === "excluded") return next();
    rememberCausalCommerceEvent(res);

    const startedAt = Date.now();
    const headers = req.headers || {};
    const userAgent = headerValue(headers, "user-agent");
    const sourceSplit = classifyCommerceDiscoverySourceSplit({
      declaredHeader: classifyDeclaredAgentDiscoverySource(
        headerValue(headers, "x-samedaydesk-agent-source"),
      ),
      receiptReferral: isReceiptReferralId(req?.query?.referral),
      observed: classifyAgentDiscoverySource(userAgent),
    });
    const agentDiscoverySource = sourceSplit.agentDiscoverySource;
    let outcomeClaim = null;
    try {
      outcomeClaim = authorizeOutcomeBinding(headers, internalToken);
    } catch {
      outcomeClaim = null;
    }
    causalEvents.get(res).taskRefRecord = registerJournalTaskBinding(buildTaskRefRecord({ claim: outcomeClaim, commerceEventId: causalEvents.get(res).id }));
    // Optional journey measurement. It does not authorize payment or identify a wallet.
    let journeyClaim = null;
    try {
      journeyClaim = parsePaidUsefulJourneyHeader(headerValue(headers, PAID_USEFUL_JOURNEY_HEADER));
    } catch {
      journeyClaim = null;
    }
    const protocol = paymentProtocol(headers);
    const paymentPresent = Boolean(protocol);
    const originClass = commerceOriginClass(req, internalToken, agentDiscoverySource, paymentPresent);
    const actorMaterial = `${req.ip || req.socket?.remoteAddress || "unknown"}|${userAgent}`;
    const actor = createHmac("sha256", secret).update(actorMaterial).digest("hex").slice(0, 24);
    const paymentMetadata = decodePaymentMetadata(headers);
    const paymentActor = paymentMetadata.payer
      ? createHmac("sha256", secret).update(`payer:${paymentMetadata.payer}`).digest("hex").slice(0, 24)
      : null;
    const paymentIdentifier = paymentMetadata.paymentId
      ? createHmac("sha256", secret).update(`payment-id:${paymentMetadata.paymentId}`).digest("hex").slice(0, 24)
      : null;
    let paidEvidenceRequest = null;
    if (route.kind === "paid" && paymentPresent) {
      try {
        const evidenceProtocol = paidEvidencePaymentProtocol(headers);
        const exactMethod = req.method;
        const exactTarget = typeof req.originalUrl === "string" ? req.originalUrl : req.url;
        const suppliedRawBody = req.rawBody;
        const contentEncoding = headerValue(headers, "content-encoding").trim().toLowerCase();
        const declaredBodyLength = headerValue(headers, "content-length");
        const transferEncoding = headerValue(headers, "transfer-encoding");
        const rawBodyKnownEmpty = suppliedRawBody === undefined
          && !transferEncoding
          && (!declaredBodyLength || declaredBodyLength === "0");
        const rawBody = Buffer.isBuffer(suppliedRawBody)
          ? Buffer.from(suppliedRawBody)
          : rawBodyKnownEmpty
            ? Buffer.alloc(0)
            : null;
        const credential = exactPaymentCredential(headers, evidenceProtocol);
        if (
          isCanonicalHttpMethod(exactMethod)
          && typeof exactTarget === "string"
          && exactTarget.length > 0
          && (!contentEncoding || contentEncoding === "identity")
          && rawBody !== null
          && typeof credential === "string"
          && credential.length > 0
        ) {
          const caller = requestCallerObservations(req, startedAt);
          let ingress = null;
          try {
            ingress = safeIngressObservation(attributionIngress?.observe(req, caller.userAgentPrefix, startedAt));
          } catch { /* Optional attribution cannot suppress evidence. */ }
          paidEvidenceRequest = Object.freeze({
            requestStartedAt: new Date(startedAt).toISOString(),
            method: exactMethod,
            originClass,
            source: agentDiscoverySource || "direct-or-unattributed",
            payerClass: paymentMetadata.payer
              ? normalizedPayerClasses.get(paymentMetadata.payer) || "unclassified"
              : "unclassified",
            paymentProtocol: evidenceProtocol,
            requestDigest: paidEvidenceRequestDigest(exactMethod, exactTarget, rawBody),
            credentialFingerprint: paidEvidenceCredentialFingerprint(secret, credential),
            attribution: Object.freeze({ ...caller, ...ingress }),
          });
        }
      } catch {
        paidEvidenceRequest = null;
      }
    }
    const queryKeys = normalizeQueryKeyNames(req.query);
    let responseProblem = null;
    let responseInputRefusalCode = null;
    let journeyResponseBody;
    let journeyBodySeen = false;
    const originalJson = typeof res.json === "function" ? res.json.bind(res) : null;
    const originalSend = typeof res.send === "function" ? res.send.bind(res) : null;
    if (originalJson) {
      res.json = function telemetryJson(body) {
        responseProblem ||= problemDetails(body);
        // Inspect only the exact owning response contract; retain no body,
        // caller keys, values or prose. The finish gate still owns eligibility.
        responseInputRefusalCode = isWriterMeasuredPaidExtractBatchPost({ ...route, method: req.method })
          && Number(res.statusCode) === 400 ? readExtractBatchInputRefusalCode(body) : null;
        if (journeyClaim && route.route === PAID_OPERATION_PATH) {
          journeyBodySeen = true;
          try {
            const encoded = JSON.stringify(body);
            journeyResponseBody = typeof encoded === "string" && encoded.length <= 65_536 ? body : undefined;
          } catch {
            journeyResponseBody = undefined;
          }
        }
        return originalJson(body);
      };
    }
    if (originalSend) {
      res.send = function telemetrySend(body) {
        responseProblem ||= problemDetails(body);
        return originalSend(body);
      };
    }
    // Explicitly scoped free observation uses the existing bounded response
    // digest capture and forward queue. It conveys no delivery or settlement.
    const freeObservationRequested = outcomeClaim?.taskRef
      && outcomeClaim.operationId === "normalized-transaction-receipt"
      && route.route === "/chain/transaction-receipt" && req.method === "GET"
      && !paymentPresent && headerValue(headers, "x-samedaydesk-observe-free-result") === "1";
    let continuationTransmission = null;
    const finishPaidEvidenceResponseDigest = paidEvidenceRequest || freeObservationRequested
      ? capturePaidEvidenceResponseDigest(res, paidEvidenceRequest?.method || req.method, route.route, {
        onCompleteBody: paidEvidenceRequest
          ? (observed) => {
            const attached = attachCallerResultFeedbackHeader(res, {
              key: process.env.CALLER_RESULT_FEEDBACK_KEY || "",
              eventId: causalEvents.get(res)?.id,
              method: paidEvidenceRequest.method,
              route: route.route,
              requestDigest: paidEvidenceRequest.requestDigest,
              responseDigest: observed.digest,
              statusCode: Number(res.statusCode || 0),
              replayed: String(res.getHeader?.("x-payment-replay") || "").toLowerCase() === "hit",
            });
            continuationTransmission = attached === true ? "transmitted" : "not_transmitted";
          }
          : null,
      })
      : null;

    res.once("finish", () => {
      try {
        const causal = causalEvents.get(res);
        if (causal?.enqueued) return;
        const status = Number(res.statusCode || 0);
      const method = String(req.method || "GET").toUpperCase();
      // Typed MCP observation owns POST /mcp economic facts. HTTP-header
      // credentials must not create a second MCP paid row.
      if (route.route === "/mcp" && !["GET", "HEAD", "OPTIONS"].includes(method)) {
        return;
      }
      if (omitsUnpaidPaidPost({
        kind: route.kind,
        route: route.route,
        method,
        paymentPresent,
      })) {
        return;
      }
      const replayed = String(res.getHeader?.("x-payment-replay") || "").toLowerCase() === "hit";
      const protocolsOffered = offeredPaymentProtocols(res);
      const settlement = decodeResponseSettlement(res);
      const requestConstruction = classifyWriterRequestConstruction({
        kind: route.kind,
        matched: route.matched,
        method,
        route: route.route,
        query: req.query || {},
        body: req.body,
      });
      const paymentFailure = paymentPresent
        ? classifyPaymentFailure({
            route: route.route,
            status,
            queryKeys: Object.keys(req.query || {}),
            error: x402FailureError(res),
            problem: responseProblem,
          })
        : { code: null, evidence: null };
      const result = classifyCommerceResult({
        route: route.route,
        kind: route.kind,
        matched: route.matched,
        paymentPresent,
        replayed,
        status,
      });
      const eventId = causal?.id || randomUUID();
      const responseFinishedAt = new Date().toISOString();
      const event = {
        v: 3,
        id: eventId,
        ts: responseFinishedAt,
        actor,
        actorEpoch,
        originClass,
        agentDiscoverySource,
        declaredAgentDiscoverySource: sourceSplit.declaredAgentDiscoverySource,
        observedAgentDiscoverySource: sourceSplit.observedAgentDiscoverySource,
        discoverySourceKind: sourceSplit.discoverySourceKind,
        method,
        route: route.route,
        matched: route.matched,
        kind: route.kind,
        queryKeys,
        requestConstruction: requestConstruction.status,
        requestConstructionRequiredKeyCount: requestConstruction.requiredKeyCount,
        paymentPresent,
        paymentCredentialParsed: paymentMetadata.credentialParsed === true,
        paymentProtocol: protocol,
        paymentFailureCode: paymentFailure.code,
        paymentFailureEvidence: paymentFailure.evidence,
        protocolsOffered,
        replayed,
        paymentActor,
        paymentIdentifier,
        settlementReference: settlement?.reference || null,
        settlementAmountAtomic: settlement?.amountAtomic || null,
        settlementNetwork: settlement?.network || null,
        settlementCurrency: settlement?.currency || null,
        status,
        result,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
      if (acceptsExtractBatchInputRefusalCode(event, responseInputRefusalCode)) {
        event.extractBatchInputRefusalCode = responseInputRefusalCode;
        try {
          const shape = observedExtractBatchInputRefusalShape(res, responseInputRefusalCode);
          if (acceptsExtractBatchInputRefusalShape(event, shape)) event.extractBatchInputRefusalShape = shape;
        } catch { /* Optional metadata must not suppress the base attempt. */ }
      }
      const paidUsefulJourney = paidUsefulJourneyMetadata(journeyClaim, {
        status,
        paymentPresent,
        body: journeyBodySeen ? journeyResponseBody : undefined,
        target: {
          origin: typeof req.query?.origin === "string" ? req.query.origin : "",
          route: typeof req.query?.route === "string" ? req.query.route : "",
          method: typeof req.query?.method === "string" && req.query.method
            ? String(req.query.method).toUpperCase()
            : "GET",
        },
        route: route.route,
      });
      if (paidUsefulJourney) event.paidUsefulJourney = paidUsefulJourney;
      let paidEvidence = null;
      let httpDeliveryRecord = null;
      let captured = null;
      if (result === "paid_success" && paidEvidenceRequest && finishPaidEvidenceResponseDigest) {
        captured = finishPaidEvidenceResponseDigest();
        const responseDigest = captured?.digest || null;
        const selectedProtocol = runtimePaymentProtocol(res);
        if (responseDigest && selectedProtocol === paidEvidenceRequest.paymentProtocol) {
          paidEvidence = {
            v: PAID_SUCCESS_V2,
            id: eventId,
            requestStartedAt: paidEvidenceRequest.requestStartedAt,
            responseFinishedAt,
            method: paidEvidenceRequest.method,
            route: route.route,
            originClass: paidEvidenceRequest.originClass,
            source: paidEvidenceRequest.source,
            payerClass: paidEvidenceRequest.payerClass,
            requestDigest: paidEvidenceRequest.requestDigest,
            credentialFingerprint: paidEvidenceRequest.credentialFingerprint,
            responseDigest,
            settlementReference: settlement?.reference || null,
            paymentProtocol: selectedProtocol,
            runtimeAttribution: PAID_EVIDENCE_RUNTIME_ATTRIBUTION,
            validatorVerdict: PAID_EVIDENCE_VALIDATOR_VERDICT,
            validatorAuthority: PAID_EVIDENCE_VALIDATOR_AUTHORITY,
            validatorSource: PAID_EVIDENCE_VALIDATOR_SOURCE,
            ...paidEvidenceRequest.attribution,
          };
          httpDeliveryRecord = buildHttpDeliveryValidationRecord({
            method: paidEvidenceRequest.method,
            resource: route.route,
            responseBytes: captured.bytes,
            responseDigest: captured.digest,
            responseByteLength: captured.byteLength,
            merchantHttpStatus: status,
            settlementReference: settlement?.reference || null,
            payerClass: paidEvidenceRequest.payerClass,
            paidEvidenceId: eventId,
            requestDigest: paidEvidenceRequest.requestDigest,
            observation: captured.observation,
          });
        }
      }
      if (freeObservationRequested && result === "paid_route_response" && finishPaidEvidenceResponseDigest) {
        captured = finishPaidEvidenceResponseDigest();
      }
      let forwardRecords = null;
      try {
        forwardRecords = buildHttpFinishForwardRecords({
          claim: outcomeClaim,
          event,
          paidEvidence,
          httpDeliveryRecord,
          captured,
          freeObservation: freeObservationRequested === true,
        });
      } catch {
        forwardRecords = null;
      }
      let taskRefRecord = null;
      try {
        taskRefRecord = buildTaskRefRecord({ claim: outcomeClaim, commerceEventId: event.id });
      } catch {
        taskRefRecord = null;
      }
      if (result === "paid_success" && !replayed && settlement?.reference) {
        // The HTTP response has already finished. Do not await this measurement
        // here; flush owns it. A failure stays observational: no retry, charge,
        // or second commerce row.
        observeContinuationTransmission(dataDir, {
          settlementReference: settlement.reference,
          transmission: continuationTransmission || "not_transmitted",
        });
      }
      if (causal) causal.enqueued = true;
      enqueue(event, paidEvidence, httpDeliveryRecord, forwardRecords, taskRefRecord);
      } catch {
        // Malformed or hostile runtime values cannot escape or produce evidence.
      }
    });
    return next();
  }

  async function snapshot(options = {}) {
    return enqueueExclusive(() => captureSnapshot(options));
  }

  async function captureSnapshot({ days = 90 } = {}) {
    const generatedAtMs = Date.now();
    const generatedAt = new Date(generatedAtMs).toISOString();
    const safeDays = Math.max(1, Math.min(365, Number(days) || 90));
    const windowCutoff = generatedAtMs - safeDays * DAY_MS;
    const externalCutoffMs = externalSinceMs === null
      ? windowCutoff
      : Math.max(windowCutoff, externalSinceMs);
    const segmentReads = [];
    for (const filePath of segmentPaths) {
      segmentReads.push(await readOwnedAttemptSegment(filePath, internalToken, retention.readCapBytes));
    }
    const currentRead = segmentReads[0];
    const rotatedRead = segmentReads[1] || emptyAttemptRead();
    const olderReads = segmentReads.slice(2);
    const rareRotatedRead = await readRareFunnelEvidence(rareFunnelRotatedPath);
    const rareCurrentRead = await readRareFunnelEvidence(rareFunnelPath);
    const rareById = new Map();
    for (const record of [...rareRotatedRead.records, ...rareCurrentRead.records]) {
      if (!rareById.has(record.id)) rareById.set(record.id, record);
    }
    const retainedRareRecords = [...rareById.values()];
    const retainedEvents = [];
    const retainedTypedEvents = [];
    for (let index = segmentReads.length - 1; index >= 0; index -= 1) {
      retainedEvents.push(...segmentReads[index].events);
      retainedTypedEvents.push(...segmentReads[index].mcpTypedEvents);
    }
    const retainedTimes = retainedEvents
      .map(eventTimestampMs)
      .filter((ms) => ms !== null);
    const retainedObservationStartMs = retainedTimes.length ? Math.min(...retainedTimes) : null;
    const retainedObservationEndMs = retainedTimes.length ? Math.max(...retainedTimes) : null;
    let maxPresent = -1;
    for (let index = 0; index < segmentReads.length; index += 1) {
      if (segmentReads[index].filePresent) maxPresent = index;
    }
    let gap = false;
    for (let index = 1; index < maxPresent; index += 1) {
      if (!segmentReads[index].filePresent) gap = true;
    }
    const capacityWithheld = segmentReads.some((read) => read.oversized || read.unstable);
    const unsafeSegment = segmentReads.some((read) => read.unsafe);
    const futureRecordCount = retainedTimes.filter((ms) => ms > generatedAtMs).length;
    const occupiedSegments = segmentReads.filter((read) => read.filePresent).length;
    const retainedBytes = segmentReads.reduce((sum, read) => sum + (Number.isFinite(read.byteLength) ? read.byteLength : 0), 0);
    const olderParseable = olderReads.reduce(
      (sum, read) => sum + read.events.length + read.mcpTypedEvents.length,
      0,
    );
    const olderUnusable = olderReads.reduce((sum, read) => sum + read.unusableRecordCount, 0);
    const typedRotatedRead = mergeAttemptReads(segmentReads.slice(1));
    const coverage = describeRetentionCoverage({
      generatedAtMs,
      requestedWindowDays: safeDays,
      retainedObservationStartMs,
      retainedObservationEndMs,
      retainedParseableEventCount: retainedTimes.length,
      integrity: {
        currentFile: {
          filePresent: currentRead.filePresent,
          parseableRecordCount: currentRead.events.length,
          unusableRecordCount: currentRead.unusableRecordCount,
        },
        rotatedFile: {
          filePresent: rotatedRead.filePresent,
          parseableRecordCount: rotatedRead.events.length,
          unusableRecordCount: rotatedRead.unusableRecordCount,
        },
        olderSegments: {
          fileCount: olderReads.length,
          presentCount: olderReads.filter((read) => read.filePresent).length,
          parseableRecordCount: olderParseable,
          unusableRecordCount: olderUnusable,
        },
        futureRecordCount,
        capacityWithheld,
        gap,
        unsafeSegment,
        prospectiveTail: prospectiveTailReport({
          retention,
          occupiedSegments,
          retainedBytes,
          gap,
          capacityWithheld,
          unsafeSegment,
        }),
      },
      baselines: {
        external: { declaredMs: externalSinceMs, cutoffMs: externalSinceMs },
        agentDiscovery: { declaredMs: agentDiscoverySinceMs, cutoffMs: null },
        agentSourceDetail: {
          declaredMs: agentSourceDetailSinceMs,
          cutoffMs: null,
          components: {
            discovery: { declaredMs: agentSourceDetailSinceMs, cutoffMs: null },
            credentialAttempt: { declaredMs: agentSourceDetailSinceMs, cutoffMs: externalSinceMs },
            paidSuccess: { declaredMs: agentSourceDetailSinceMs, cutoffMs: externalSinceMs },
          },
        },
        mcpTransportProbe: { declaredMs: mcpTransportProbeSinceMs, cutoffMs: externalSinceMs },
        credentialAttempt: { declaredMs: credentialAttemptSinceMs, cutoffMs: externalSinceMs },
        settlementEvidence: { declaredMs: settlementEvidenceSinceMs, cutoffMs: externalSinceMs },
        requestConstruction: { declaredMs: requestConstructionSinceMs, cutoffMs: null },
      },
    });
    const windowedEvents = retainedEvents.filter((event) => {
      const ms = eventTimestampMs(event);
      return ms !== null && ms >= windowCutoff;
    });
    const windowedTypedEvents = retainedTypedEvents.filter((event) => {
      const ms = eventTimestampMs(event);
      return ms !== null && ms >= windowCutoff && ms <= generatedAtMs;
    });
    const events = windowedEvents.filter((event) => (
      event.originClass === "external"
      && eventTimestampMs(event) >= externalCutoffMs
    ));
    const policyContractFunnel = summarizePolicyContractFunnels(windowedEvents.filter((event) => (
      event.originClass === "external" || event.originClass === "crawler"
    )));
    const credentialHeaderEvents = events.filter((event) => (
      event.paymentPresent === true
      && event.kind === "paid"
      && event.matched === true
      && (credentialAttemptSinceMs === null || Date.parse(event.ts) >= credentialAttemptSinceMs)
    ));
    const credentialAttemptEvents = credentialHeaderEvents.filter((event) => event.paymentCredentialParsed === true);
    const agentDiscoveryEvents = windowedEvents.filter((event) => (
      event.originClass === "crawler"
      && (agentDiscoverySinceMs === null || Date.parse(event.ts) >= agentDiscoverySinceMs)
      && event.matched === true
      && (event.kind === "discovery" || event.kind === "paid")
    ));
    const constructedRequestEvents = windowedEvents.filter((event) => (
      requestConstructionSinceMs !== null
      && Date.parse(event.ts) >= requestConstructionSinceMs
      && (event.originClass === "external" || event.originClass === "crawler")
      && isConstructedRequestFunnelEvent(event)
      && eventResult(event) === "challenge"
    ));
    const constructedRequestBySource = emptyCounts();
    const constructedRequestByRoute = emptyCounts();
    const constructedRequestActors = new Map();
    const constructedRequestActorCountsBySource = new Map();
    for (const event of constructedRequestEvents) {
      const source = controlledEventSource(
        event,
        event.originClass === "crawler" ? "unattributed-crawler" : "direct-or-unattributed",
      );
      increment(constructedRequestBySource, source);
      increment(constructedRequestByRoute, event.route);
      constructedRequestActors.set(event.actor, (constructedRequestActors.get(event.actor) || 0) + 1);
      incrementActorBySource(constructedRequestActorCountsBySource, source, event.actor);
    }
    const constructedRequestActorsBySource = Object.fromEntries(
      [...constructedRequestActorCountsBySource.keys()].sort().map((source) => [
        source,
        actorCount(constructedRequestActorCountsBySource, source),
      ]),
    );
    const repeatConstructedRequestActorsBySource = Object.fromEntries(
      [...constructedRequestActorCountsBySource.keys()].sort().map((source) => [
        source,
        repeatActorCount(constructedRequestActorCountsBySource, source),
      ]),
    );

    const agentDiscoveryBySource = emptyCounts();
    const agentDiscoveryByRoute = emptyCounts();
    const agentDiscoveryBySourceRoute = Object.create(null);
    const agentDiscoveryActors = new Map();
    const agentChallengeBySource = emptyCounts();
    const agentChallengeByRoute = emptyCounts();
    const agentChallengeBySourceRoute = Object.create(null);
    const agentChallengeActors = new Map();
    const agentChallengeFirstAt = new Map();
    const agentChallengeFirstSource = new Map();
    let agentPaidRouteObservations = 0;
    let agentChallengeObservations = 0;
    for (const event of agentDiscoveryEvents) {
      const source = typeof event.agentDiscoverySource === "string"
        && /^[a-z][a-z0-9-]{1,39}$/.test(event.agentDiscoverySource)
        ? event.agentDiscoverySource
        : "unattributed-crawler";
      increment(agentDiscoveryBySource, source);
      increment(agentDiscoveryByRoute, event.route);
      if (!agentDiscoveryBySourceRoute[source]) agentDiscoveryBySourceRoute[source] = emptyCounts();
      increment(agentDiscoveryBySourceRoute[source], event.route);
      agentDiscoveryActors.set(event.actor, (agentDiscoveryActors.get(event.actor) || 0) + 1);
      if (event.kind === "paid") {
        agentPaidRouteObservations += 1;
        if (eventResult(event) === "challenge") {
          agentChallengeObservations += 1;
          increment(agentChallengeBySource, source);
          increment(agentChallengeByRoute, event.route);
          if (!agentChallengeBySourceRoute[source]) agentChallengeBySourceRoute[source] = emptyCounts();
          increment(agentChallengeBySourceRoute[source], event.route);
          agentChallengeActors.set(event.actor, (agentChallengeActors.get(event.actor) || 0) + 1);
          const observedAt = Date.parse(event.ts);
          const prior = agentChallengeFirstAt.get(event.actor);
          if (Number.isFinite(observedAt) && (!Number.isFinite(prior) || observedAt < prior)) {
            agentChallengeFirstAt.set(event.actor, observedAt);
            agentChallengeFirstSource.set(event.actor, source);
          }
        }
      }
    }

    const byResult = emptyCounts();
    const byRoute = emptyCounts();
    const unmatchedRequests = emptyCounts();
    const semanticUnmatched = emptyCounts();
    const mcpTransportProbeByRoute = emptyCounts();
    const actors = new Map();
    const semanticUnmatchedActors = new Map();
    const mcpTransportProbeActors = new Map();
    const paidActors = new Map();
    const paidSuccessByRoute = emptyCounts();
    const byProtocolResult = emptyCounts();
    const paidSuccessByProtocol = emptyCounts();
    const paidSuccessByDiscoverySource = emptyCounts();
    const paidSuccessByDiscoverySourceRoute = Object.create(null);
    const paidSuccessByClass = emptyCounts();
    const paidSuccessByClassRoute = Object.create(null);
    const independentPaidSuccessByDiscoverySource = emptyCounts();
    const independentPaidActors = new Map();
    const agentChallengeConvertedActors = new Map();
    const independentAgentChallengeConvertedActors = new Map();
    const agentChallengeConvertedBySource = emptyCounts();
    const agentChallengeConvertedByClass = emptyCounts();
    let agentChallengeConvertedPaidSuccesses = 0;
    const credentialAttemptByProtocol = emptyCounts();
    const credentialAttemptByResult = emptyCounts();
    const credentialAttemptByRoute = emptyCounts();
    const credentialAttemptBySource = emptyCounts();
    const credentialAttemptByClass = emptyCounts();
    const credentialAttemptByFailureCode = emptyCounts();
    const credentialAttemptByFailureEvidence = emptyCounts();
    const credentialAttemptActors = new Map();
    for (const event of credentialAttemptEvents) {
      if (event.paymentProtocol) increment(credentialAttemptByProtocol, event.paymentProtocol);
      increment(credentialAttemptByResult, eventResult(event));
      increment(credentialAttemptByRoute, event.route);
      const source = typeof event.agentDiscoverySource === "string"
        && /^[a-z][a-z0-9-]{1,39}$/.test(event.agentDiscoverySource)
        ? event.agentDiscoverySource
        : "direct-or-unattributed";
      increment(credentialAttemptBySource, source);
      const paymentClass = event.paymentActor
        ? paymentClassByActor.get(event.paymentActor) || "unclassified"
        : "unclassified";
      increment(credentialAttemptByClass, paymentClass);
      const failureCode = event.paymentFailureCode || classifyPaymentFailureCode({
        route: event.route,
        status: event.status,
        queryKeys: event.queryKeys,
      });
      if (failureCode) {
        increment(credentialAttemptByFailureCode, failureCode);
        // Absent evidence stays not_retained. Do not backfill generic_402 from status alone.
        const storedEvidence = hasOwn(event, "paymentFailureEvidence")
          ? event.paymentFailureEvidence
          : null;
        increment(
          credentialAttemptByFailureEvidence,
          paymentFailureEvidenceMatchesCode(storedEvidence, failureCode)
            ? storedEvidence
            : PAYMENT_FAILURE_EVIDENCE_NOT_RETAINED,
        );
      }
      const attemptActor = event.paymentActor || event.actor;
      credentialAttemptActors.set(attemptActor, (credentialAttemptActors.get(attemptActor) || 0) + 1);
    }
    let paymentIdentifierEvents = 0;
    let replaySuccessEvents = 0;
    let settlementReferenceEligiblePaidSuccesses = 0;
    let settlementReferencePaidSuccesses = 0;
    const settlementReferences = new Set();
    const settlementEvidenceByClass = Object.create(null);
    for (const event of events) {
      const result = eventResult(event);
      increment(byResult, result);
      increment(byRoute, event.route);
      if (result === "unmatched") {
        increment(unmatchedRequests, event.route);
        if (MCP_TRANSPORT_PROBE_ROUTES.has(event.route)
          && (mcpTransportProbeSinceMs === null || Date.parse(event.ts) >= mcpTransportProbeSinceMs)) {
          increment(mcpTransportProbeByRoute, event.route);
          mcpTransportProbeActors.set(
            event.actor,
            (mcpTransportProbeActors.get(event.actor) || 0) + 1,
          );
        }
        if (isSemanticUnmatched(event)) {
          increment(semanticUnmatched, event.route);
          semanticUnmatchedActors.set(
            event.actor,
            (semanticUnmatchedActors.get(event.actor) || 0) + 1,
          );
        }
      }
      if (event.paymentIdentifier) paymentIdentifierEvents += 1;
      if (result === "replay_success") replaySuccessEvents += 1;
      if (result === "paid_success") {
        increment(paidSuccessByRoute, event.route);
        if (event.paymentProtocol) increment(paidSuccessByProtocol, event.paymentProtocol);
        const paidActor = event.paymentActor || event.actor;
        paidActors.set(paidActor, (paidActors.get(paidActor) || 0) + 1);
        const paymentClass = event.paymentActor
          ? paymentClassByActor.get(event.paymentActor) || "unclassified"
          : "unclassified";
        const discoverySource = typeof event.agentDiscoverySource === "string"
          && /^[a-z][a-z0-9-]{1,39}$/.test(event.agentDiscoverySource)
          ? event.agentDiscoverySource
          : "direct-or-unattributed";
        increment(paidSuccessByDiscoverySource, discoverySource);
        if (!paidSuccessByDiscoverySourceRoute[discoverySource]) {
          paidSuccessByDiscoverySourceRoute[discoverySource] = emptyCounts();
        }
        increment(paidSuccessByDiscoverySourceRoute[discoverySource], event.route);
        increment(paidSuccessByClass, paymentClass);
        if (!paidSuccessByClassRoute[paymentClass]) paidSuccessByClassRoute[paymentClass] = emptyCounts();
        increment(paidSuccessByClassRoute[paymentClass], event.route);
        if (paymentClass === "independent") {
          independentPaidActors.set(paidActor, (independentPaidActors.get(paidActor) || 0) + 1);
          increment(independentPaidSuccessByDiscoverySource, discoverySource);
        }
        const challengeFirstAt = agentChallengeFirstAt.get(event.actor);
        const challengeSource = agentChallengeFirstSource.get(event.actor);
        const paidAt = Date.parse(event.ts);
        if (Number.isFinite(challengeFirstAt)
          && challengeSource
          && Number.isFinite(paidAt)
          && paidAt >= challengeFirstAt) {
          agentChallengeConvertedPaidSuccesses += 1;
          agentChallengeConvertedActors.set(
            event.actor,
            (agentChallengeConvertedActors.get(event.actor) || 0) + 1,
          );
          increment(agentChallengeConvertedBySource, challengeSource);
          increment(agentChallengeConvertedByClass, paymentClass);
          if (paymentClass === "independent") {
            independentAgentChallengeConvertedActors.set(
              event.actor,
              (independentAgentChallengeConvertedActors.get(event.actor) || 0) + 1,
            );
          }
        }
        if (settlementEvidenceSinceMs !== null && Date.parse(event.ts) >= settlementEvidenceSinceMs) {
          settlementReferenceEligiblePaidSuccesses += 1;
          if (!settlementEvidenceByClass[paymentClass]) {
            settlementEvidenceByClass[paymentClass] = { paidSuccesses: 0, withReference: 0, missingReference: 0 };
          }
          settlementEvidenceByClass[paymentClass].paidSuccesses += 1;
          if (TRANSACTION_HASH_PATTERN.test(String(event.settlementReference || ""))) {
            settlementReferencePaidSuccesses += 1;
            settlementReferences.add(String(event.settlementReference).toLowerCase());
            settlementEvidenceByClass[paymentClass].withReference += 1;
          } else {
            settlementEvidenceByClass[paymentClass].missingReference += 1;
          }
        }
      }
      if (result === "challenge") {
        for (const protocol of event.protocolsOffered || []) {
          increment(byProtocolResult, `${protocol}_challenge`);
        }
      } else if (event.paymentProtocol) {
        increment(byProtocolResult, `${event.paymentProtocol}_${result}`);
      }
      actors.set(event.actor, (actors.get(event.actor) || 0) + 1);
    }

    const sellerEvents = events.filter((event) => event.route === PAID_OPERATION_PATH);
    const sellerTransactionPlane = {
      paidSuccess: 0,
      replayNotPromoted: 0,
      failedOrRejected: 0,
      settlementReferencePresent: 0,
      settlementReferenceAbsent: 0,
    };
    for (const event of sellerEvents) {
      const sellerResult = eventResult(event);
      if (sellerResult === "paid_success") {
        sellerTransactionPlane.paidSuccess += 1;
        if (TRANSACTION_HASH_PATTERN.test(String(event.settlementReference || ""))) {
          sellerTransactionPlane.settlementReferencePresent += 1;
        } else {
          sellerTransactionPlane.settlementReferenceAbsent += 1;
        }
      } else if (sellerResult === "replay_success") {
        sellerTransactionPlane.replayNotPromoted += 1;
      } else if (sellerResult === "validation_failure" || sellerResult === "service_failure") {
        sellerTransactionPlane.failedOrRejected += 1;
      }
    }
    let diagnosticRead = "empty";
    let diagnosticRows = [];
    try {
      const storedValidations = await openStore(dataDir).readValidations();
      const sellerPaidIds = new Set(
        sellerEvents
          .filter((event) => eventResult(event) === "paid_success")
          .map((event) => event.id),
      );
      diagnosticRows = storedValidations.filter((row) => {
        if (row.resource !== PAID_OPERATION_PATH) return false;
        const capturedMs = Date.parse(row.capturedAt);
        if (!Number.isFinite(capturedMs) || capturedMs < windowCutoff || capturedMs > generatedAtMs) return false;
        return sellerPaidIds.has(row.paidEvidenceId);
      });
      diagnosticRead = storedValidations.length === 0 ? "empty" : "read";
    } catch {
      diagnosticRead = "unavailable";
      diagnosticRows = [];
    }
    const paidDiagnosticReportContract = publicPaidDiagnosticMeasurement({
      rows: diagnosticRows,
      read: diagnosticRead,
      transactionPlane: sellerTransactionPlane,
    });

    const paidSuccessEvents = events.filter((event) => eventResult(event) === "paid_success");
    const agentSourceFunnel = buildAgentSourceFunnel({
      discoveryEvents: agentDiscoveryEvents,
      credentialAttemptEvents,
      paidSuccessEvents,
      paymentClassByActor,
    });
    const agentSourceDetailDiscoveryEvents = agentSourceDetailSinceMs === null
      ? []
      : agentDiscoveryEvents.filter((event) => Date.parse(event.ts) >= agentSourceDetailSinceMs);
    const agentSourceDetailCredentialEvents = agentSourceDetailSinceMs === null
      ? []
      : credentialAttemptEvents.filter((event) => Date.parse(event.ts) >= agentSourceDetailSinceMs);
    const agentSourceDetailPaidSuccessEvents = agentSourceDetailSinceMs === null
      ? []
      : paidSuccessEvents.filter((event) => Date.parse(event.ts) >= agentSourceDetailSinceMs);
    const agentSourceDetailFunnel = buildAgentSourceFunnel({
      discoveryEvents: agentSourceDetailDiscoveryEvents,
      credentialAttemptEvents: agentSourceDetailCredentialEvents,
      paidSuccessEvents: agentSourceDetailPaidSuccessEvents,
      paymentClassByActor,
    });

    const publicSnapshot = {
      generatedAt,
      mcpFunnel: summarizeMcpFunnel(segmentReads.flatMap(read => read.mcpFunnelRows),
        windowCutoff, generatedAtMs, CANONICAL_EVENT_ORIGIN_CLASSES),
      actorContinuity: {
        scope: "key_generation_pseudonyms",
        currentEpoch: actorEpoch,
        observedEpochCount: new Set(windowedEvents.map(event => event.actorEpoch).filter(Boolean)).size,
        legacyEventsWithoutEpoch: windowedEvents.filter(event => !event.actorEpoch).length,
        crossEpochIdentity: "unavailable",
        distinctPeople: null,
        newUsers: null,
        policy: "Actor counters count opaque pseudonyms, not people or acquisition. Rotation can split one caller across epochs; historical rows are not re-identified. Settlement and revenue require their existing evidence.",
      },
      journalCaptureMetadata: {
        unverifiedRecords: segmentReads.reduce((sum, read) => sum + read.unverifiedJournalCutCount, 0),
        policy: "Structurally recognized cuts without current-key authentication establish no coverage or observation time. Rotation, tampering, and an unknown key are indistinguishable here; retained rows are not a fresh writer-defect finding.",
      },
      windowDays: safeDays,
      requestedWindowDays: safeDays,
      requestedWindowStart: coverage.requestedWindowStart,
      requestedWindowEnd: coverage.requestedWindowEnd,
      requestedWindowComplete: coverage.requestedWindowComplete,
      requestedWindowCoverage: coverage.requestedWindowCoverage,
      requestConstructionCoverage: coverage.metrics.requestConstruction.coverage,
      retainedParseableEventCount: coverage.retainedParseableEventCount,
      integrityStatus: coverage.integrityStatus,
      coverage,
      freePageChange: summarizeFreePageChange(windowedEvents, {
        capture: pageChangeCapture, writerHealthy: !writerFailure,
        requestedWindowCoverage: coverage.requestedWindowCoverage, externalCutoffMs, generatedAtMs,
      }),
      extractionTrial: summarizeExtractionTrial(windowedEvents, {
        captureStartedAt: extractionTrialCaptureStartedAt, writerHealthy: !writerFailure,
        requestedWindowCoverage: coverage.requestedWindowCoverage, externalCutoffMs, generatedAtMs,
      }),
      extractBatchInputRefusals: summarizeExtractBatchInputRefusals(events, coverage.requestedWindowCoverage),
      durableRareFunnel: summarizeDurableRareFunnel({
        generatedAtMs,
        requestedWindowDays: safeDays,
        retainedRecords: retainedRareRecords,
        currentRead: rareCurrentRead,
        rotatedRead: rareRotatedRead,
        rareMaxBytes: boundedRareMaxBytes,
        credentialAttemptSinceMs,
      }),
      mcpTyped: {
        ...summarizeMcpTypedView(windowedTypedEvents),
        coverage: describeMcpTypedSourceCoverage({
          generatedAtMs,
          requestedWindowDays: safeDays,
          retainedTypedEvents,
          currentRead,
          rotatedRead: typedRotatedRead,
          mcpTypedSinceMs,
          mcpTypedFreshnessMaxAgeMs: typedFreshnessMaxAgeMs,
        }),
      },
      externalSince: externalSinceMs === null ? null : new Date(externalSinceMs).toISOString(),
      trafficProvenance: buildTrafficProvenance({
        windowedEvents,
        externalEvents: events,
        requestConstructionSinceMs,
        credentialAttemptSinceMs,
      }),
      firstChallengeCohorts: summarizeChallengeCohorts([
        { name: "external", events, coverage: coverage.metrics?.external?.coverage },
        { name: "declared_crawler", events: agentDiscoveryEvents, coverage: coverage.metrics?.agentDiscovery?.coverage },
      ], { generatedAtMs, credentialAttemptSinceMs, externalCredentialAttemptCoverage: coverage.metrics?.credentialAttempt?.coverage }),
      externalEvents: events.length,
      externalActors: actors.size,
      repeatExternalActors: [...actors.values()].filter((count) => count > 1).length,
      paidSuccessActors: paidActors.size,
      repeatPaidSuccessActors: [...paidActors.values()].filter((count) => count > 1).length,
      independentPaidSuccessActors: independentPaidActors.size,
      repeatIndependentPaidSuccessActors: [...independentPaidActors.values()].filter((count) => count > 1).length,
      agentDiscoverySince: agentDiscoverySinceMs === null ? null : new Date(agentDiscoverySinceMs).toISOString(),
      agentDiscoveryObservations: agentDiscoveryEvents.length,
      agentDiscoveryActors: agentDiscoveryActors.size,
      repeatAgentDiscoveryActors: [...agentDiscoveryActors.values()].filter((count) => count > 1).length,
      agentDiscoveryBySource,
      agentDiscoveryByRoute,
      agentDiscoveryBySourceRoute,
      agentSourceFunnel,
      agentSourceTaxonomyVersion: "ai-provider-purpose-v1",
      agentSourceTaxonomyLabels: AI_PROVIDER_SOURCE_PATTERNS.map(([source]) => source),
      agentSourceDetailSince: agentSourceDetailSinceMs === null
        ? null
        : new Date(agentSourceDetailSinceMs).toISOString(),
      agentSourceDetailObservations: agentSourceDetailDiscoveryEvents.length,
      agentSourceDetailActors: new Set(
        agentSourceDetailDiscoveryEvents.map((event) => event.actor),
      ).size,
      agentSourceDetailFunnel,
      agentPaidRouteObservations,
      agentChallengeObservations,
      agentChallengeActors: agentChallengeActors.size,
      repeatAgentChallengeActors: [...agentChallengeActors.values()].filter((count) => count > 1).length,
      agentChallengeRate: agentPaidRouteObservations
        ? agentChallengeObservations / agentPaidRouteObservations
        : null,
      agentChallengeBySource,
      agentChallengeByRoute,
      agentChallengeBySourceRoute,
      requestConstructionSince: requestConstructionSinceMs === null
        ? null
        : new Date(requestConstructionSinceMs).toISOString(),
      constructedRequestEvents: constructedRequestEvents.length,
      constructedRequestActors: constructedRequestActors.size,
      repeatConstructedRequestActors: [...constructedRequestActors.values()].filter((count) => count > 1).length,
      constructedRequestBySource,
      constructedRequestActorsBySource,
      repeatConstructedRequestActorsBySource,
      constructedRequestByRoute,
      agentChallengeConvertedPaidSuccesses,
      agentChallengeConvertedActors: agentChallengeConvertedActors.size,
      independentAgentChallengeConvertedActors: independentAgentChallengeConvertedActors.size,
      agentChallengeActorConversionRate: agentChallengeActors.size
        ? agentChallengeConvertedActors.size / agentChallengeActors.size
        : null,
      agentChallengeConvertedBySource,
      agentChallengeConvertedByClass,
      credentialAttemptSince: credentialAttemptSinceMs === null ? null : new Date(credentialAttemptSinceMs).toISOString(),
      paymentHeaderEvents: credentialHeaderEvents.length,
      parseableCredentialAttemptEvents: credentialAttemptEvents.length,
      unparseablePaymentHeaderEvents: credentialHeaderEvents.length - credentialAttemptEvents.length,
      parseableCredentialAttemptActors: credentialAttemptActors.size,
      repeatParseableCredentialAttemptActors: [...credentialAttemptActors.values()].filter((count) => count > 1).length,
      credentialAttemptByProtocol,
      credentialAttemptByResult,
      credentialAttemptByRoute,
      credentialAttemptBySource,
      credentialAttemptByClass,
      credentialAttemptByFailureCode,
      credentialAttemptByFailureEvidence,
      paidSuccessByRoute,
      paidSuccessByProtocol,
      paidSuccessByDiscoverySource,
      paidSuccessByDiscoverySourceRoute,
      paidSuccessByClass,
      paidSuccessByClassRoute,
      independentPaidSuccessByDiscoverySource,
      settlementEvidenceSince: settlementEvidenceSinceMs === null ? null : new Date(settlementEvidenceSinceMs).toISOString(),
      settlementReferenceEligiblePaidSuccesses,
      settlementReferencePaidSuccesses,
      missingSettlementReferencePaidSuccesses: settlementReferenceEligiblePaidSuccesses - settlementReferencePaidSuccesses,
      distinctSettlementReferences: settlementReferences.size,
      settlementReferenceCoverage: settlementReferenceEligiblePaidSuccesses
        ? settlementReferencePaidSuccesses / settlementReferenceEligiblePaidSuccesses
        : null,
      settlementEvidenceByClass,
      byProtocolResult,
      paymentIdentifierEvents,
      replaySuccessEvents,
      byResult,
      byRoute,
      unmatchedRequests,
      mcpTransportProbeSince: mcpTransportProbeSinceMs === null ? null : new Date(mcpTransportProbeSinceMs).toISOString(),
      mcpTransportProbeEvents: Object.values(mcpTransportProbeByRoute).reduce((sum, count) => sum + count, 0),
      mcpTransportProbeActors: mcpTransportProbeActors.size,
      repeatMcpTransportProbeActors: [...mcpTransportProbeActors.values()].filter((count) => count > 1).length,
      mcpTransportProbeByRoute,
      semanticUnmatchedEvents: Object.values(semanticUnmatched).reduce((sum, count) => sum + count, 0),
      semanticUnmatchedActors: semanticUnmatchedActors.size,
      repeatSemanticUnmatchedActors: [...semanticUnmatchedActors.values()].filter((count) => count > 1).length,
      semanticUnmatched,
      semanticUnmatchedHeuristic: "v1-high-precision-route-keywords",
      policyContractFunnel,
      policyContractFunnelPolicy: "Prospective exact-route measurement only. It counts privacy-safe same-client progression from a successful free policy-contract read to the matching paid-route challenge, parseable credential, and paid delivery. Historical /schemas/* events are ambiguous and excluded. Counts include external and declared crawler clients, retain no actor identifiers, and are reach or funnel evidence rather than authenticated identity or demand.",
      mcpTransportProbePolicy: "After the declared MCP transport-probe baseline, only four common public client expectations are counted: /mcp/sse, /mcp/messages, /mcp/tools, and /mcp/events. Arbitrary MCP subpaths remain grouped as /mcp/*, and probe counts remain acquisition-friction evidence rather than demand until an independent actor repeats or converts.",
      agentDiscoveryPolicy: "After the declared machine-discovery baseline, recognized crawler and agent-indexer user-agent families are reduced to a controlled source label at ingestion. SameDayDesk-owned monitor user agents are excluded. Raw user-agent strings and network addresses are not retained in the public snapshot. Per-source observations, distinct and repeat secret-keyed actors, paid-route reach, HTTP 402 challenge delivery, credential attempts, and paid outcomes distinguish broad machine reach from repeated crawler volume and later payment conversion. Challenge-to-payment conversion is attributed to the source of the first observed same-actor challenge. These observations are not authenticated referrals, buyer intent, or demand.",
      agentSourceDetailPolicy: "The ai-provider-purpose-v1 cohort begins only at agentSourceDetailSince and classifies exact provider-published HTTP user-agent tokens for OpenAI search, user fetch, and training; Anthropic search, user fetch, and training; Perplexity search and user fetch; and Google Cloud Vertex agent crawls. Google-Extended is intentionally absent because Google documents that it has no separate HTTP user-agent string. Labels are user-agent observations rather than IP-verified identities or referral proof. Historical generic events are not reclassified. Discovery counts use that detail baseline. Credential and paid components stay clipped by externalSince when that cutoff is declared. Coverage reports those component observation starts separately, and the mixed metric is complete only when every component is complete over the same observation start.",
      unmatched: unmatchedRequests,
      paymentClassPolicy: "Explicit known-payer rules classify internal, marketplace validation, incentivized, affiliated, or independently confirmed buyers. Unknown or missing payer identities remain unclassified and never become independent by inference.",
      discoveryConversionPolicy: "A submitted payment credential overrides crawler classification so paying agents remain in economic telemetry. Controlled user-agent source labels attribute the client channel but are self-declared and do not independently authenticate a registry referral. Challenge-to-paid conversion uses the same secret-keyed network-and-user-agent actor before and after the challenge and is therefore a conservative continuity lower bound, not an identity claim. SameDayDesk owner monitors remain excluded before this rule.",
      credentialAttemptPolicy: "After the declared credential-attempt baseline, a parseable attempt must carry a syntactically complete x402 v2 exact Base-style binding or MPP evm/charge credential. Signature validity and settlement are separate later outcomes. Controlled failure codes are derived from required query-key presence, x402 response error classes, or MPP Problem Details. paymentFailureEvidence records only which allowlisted selector produced the code: verifier_text, generic_402, request_shape, or http_status. generic_402 means HTTP 402 alone selected payment_verification_failed and is not proof a facilitator rejected a valid payment. A failure code with no stored evidence is counted not_retained and its historical reason is unknown. Public output contains only aggregate protocol, result, route, source, payer class, failure-code, and failure-evidence counts; raw credentials, errors, bodies, query values, actors, and payer addresses are not exposed.",
      requestConstructionPolicy: "Prospective seller-declared GET measurement, plus the exact declared paid POST /extract/batch body. A constructed GET must target an exact paid route, carry a non-empty scalar for every required non-secret query key from that route's canonical Bazaar request contract, and receive an HTTP 402 challenge rather than validation failure. A constructed POST /extract/batch must pass the merchant's synchronous input validator (1 to 5 bounded public HTTPS URL strings, valid optional fields and no extra keys) and receive an HTTP 402 challenge. GET values are inspected for scalar non-emptiness by one shared presence predicate, and a stored query key name is kept only when that same predicate says the runtime value is present. Empty or whitespace strings, arrays of only absent values, null, objects, and non-finite numbers are absent; finite numbers including 0 and booleans including false are present. Optional absent names are omitted and do not alter payment-failure classification, which still sees the original key names. Previously stored mismatched lines stay rejected and are not backfilled. POST bodies use that validator without DNS lookup or source fetching. Invalid or incomplete POST input is classified missing_required_input. Values are neither retained nor published. Header, cookie, path, other POST bodies, unsafe unpaid POST, credential-like required names, and undeclared contracts remain unmeasured. Public output contains aggregate events, distinct secret-keyed actor counts, controlled source labels, and canonical routes only. Construction proves neither input validity, buyer intent, payment authorization, settlement, nor demand.",
      settlementEvidencePolicy: "After the declared settlement-evidence baseline, a successful paid response should carry a valid Base transaction reference in PAYMENT-RESPONSE or Payment-Receipt. Raw response headers and transaction references remain private; public output exposes only coverage counts by evidence class.",
      paidDiagnosticReportContract,
      paidDiagnosticReportContractPolicy: "Prospective report-contract measurement for ordinary paid GET or POST /commerce/seller-integrity-audit responses whose bounded bytes were captured and joined to an external paid-success event in this window. A schema-complete audit, including repair_required, can be a delivered diagnostic. An incomplete, malformed, truncated, or oversized body cannot. Schema conformance is not buyer usefulness, so usefulness stays unknown on this plane. The population unit is a paid HTTP response, not a customer. Public output is counts only: no raw credentials, target queries, report bodies, or settlement hashes. An old settlement with no captured validation stays unknown and is not backfilled. Transaction counts, transport class, and useful output stay separate. Cash and recognized revenue stay 0.",
      durableRareFunnelPolicy: "Credential-attempt and rare payment-outcome rows are mirrored into a separately rotated rare-funnel store so ordinary /mcp probe volume cannot erase them from the shared event stream. The durableRareFunnel plane reports its own window coverage, capture version, reset policy, and provenance. It never backfills pre-capture history, never stores raw credentials or addresses, treats actor hashes as continuity keys rather than identity, leaves usefulness unknown without separate authority, and does not invent revenue classification. Public payment counters on this plane count originClass external only. Verified internal-token rows and self-reported owner-monitor rows remain in originPopulations; they are not external demand and not independent. A rare row keeps the origin class stored at capture. Stream-local counters remain stream-local; settlement ledger and private paid-success evidence stay separate accepted planes.",
      boundary: "Aggregate external observations after the declared experiment baseline only. Known internal, SameDayDesk-owned monitor, crawler, and exploit-probe traffic is excluded from demand and reported as separate retained populations, but unidentified automated fetchers can remain. Unattributed external activity stays unattributed and is not independent. Separately reported agent-discovery observations begin at their own declared baseline and are user-agent-declared crawler or indexer fetches of known discovery and paid routes; SameDayDesk-owned monitor user agents are excluded, and the remainder are neither authenticated catalog referrals nor buyer intent. Unmatched requests are acquisition misses, not intents. Known MCP transport probes and semantic-unmatched counts remain acquisition-friction evidence and do not become demand until an independent caller repeats or converts. Paid-success actors use a secret-keyed payer pseudonym when an x402 payload exposes a valid EVM payer, otherwise the network/user-agent pseudonym. Payment classes are applied against those pseudonyms at read time, so known marketplace verification can be reclassified without storing a raw address. Unknown payers remain unclassified. Protocol counts distinguish submitted x402 and MPP credentials plus protocols advertised by a 402; they do not expose credentials. Settlement-reference coverage begins only at its declared baseline; raw transaction references remain on the private volume and are not returned publicly. Idempotent replay successes are reported separately and do not create a second paid-success event. Counts are not public buyer identities or calibrated forecasts. Historical rows are not re-identified from timing, address, or user-agent.",
    };
    const externalMetric = coverage.metrics?.external || null;
    const externalObservationStart = typeof externalMetric?.observationStart === "string"
      ? externalMetric.observationStart
      : null;
    const requestedStartMs = Date.parse(publicSnapshot.requestedWindowStart);
    const externalObservationStartMs = Date.parse(externalObservationStart);
    // Paid-success rows are already clipped at max(requested start, externalSince).
    // Keep the requested window, and do not call that clip complete coverage of it.
    rememberLineageEvents(publicSnapshot, Object.freeze({
      paidSuccessActors: paidActors.size,
      windowStart: publicSnapshot.requestedWindowStart,
      windowEnd: publicSnapshot.requestedWindowEnd,
      windowCoverage: publicSnapshot.requestedWindowCoverage,
      externalObservationStart,
      externalObservationCoverage: typeof externalMetric?.coverage === "string"
        ? externalMetric.coverage
        : null,
      externalObservationCoversRequestedWindow: Number.isFinite(externalObservationStartMs)
        && Number.isFinite(requestedStartMs)
        ? externalObservationStartMs <= requestedStartMs
        : null,
      settlementBaseline: publicSnapshot.settlementEvidenceSince,
      rows: Object.freeze(paidSuccessEvents.map(lineageEventRow)),
    }));
    return publicSnapshot;
  }

  async function ownedSegmentBytes(filePath) {
    const entry = await ownedAttemptEntry(filePath);
    if (!entry) return 0;
    if (entryIsUnsafe(entry)) throw new Error("unsafe commerce journal file");
    return entry.size;
  }

  async function storageStatus() {
    const unavailable = {
      ready: false,
      currentBytes: null,
      rotatedBytes: null,
      paidEvidenceBytes: null,
      rareFunnelBytes: null,
      rareFunnelRotatedBytes: null,
      boundedBytes: retention.aggregateMaxBytes,
      rareBoundedBytes: boundedRareMaxBytes * 2,
      writerGate,
      prospectiveTail: prospectiveTailReport({ retention }),
    };
    try {
      return await enqueueExclusive(async () => {
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        const segmentBytes = [];
        for (const filePath of segmentPaths) segmentBytes.push(await ownedSegmentBytes(filePath));
        const [paidEvidenceBytes, rareFunnelBytes, rareFunnelRotatedBytes] = await Promise.all([
          stat(paidEvidencePath).then((entry) => entry.size).catch(() => 0),
          stat(rareFunnelPath).then((entry) => entry.size).catch(() => 0),
          stat(rareFunnelRotatedPath).then((entry) => entry.size).catch(() => 0),
        ]);
        const retainedBytes = segmentBytes.reduce((sum, size) => sum + size, 0);
        return {
          ready: true,
          currentBytes: segmentBytes[0] || 0,
          rotatedBytes: segmentBytes[1] || 0,
          paidEvidenceBytes,
          rareFunnelBytes,
          rareFunnelRotatedBytes,
          boundedBytes: retention.aggregateMaxBytes,
          rareBoundedBytes: boundedRareMaxBytes * 2,
          writerGate,
          prospectiveTail: prospectiveTailReport({
            retention,
            occupiedSegments: segmentBytes.filter((size) => size > 0).length,
            retainedBytes,
            capacityWithheld: segmentBytes.some((size) => size > retention.readCapBytes),
          }),
        };
      });
    } catch {
      return unavailable;
    }
  }

  function observeRetainedUse(input) {
    return observeBound(() => outcomeBinding.observeRetainedUse(input));
  }

  function observeMockedSettlementBoundary(input) {
    return observeBound(() => outcomeBinding.observeMockedSettlementBoundary(input));
  }

  function observeRuntimeSettlementReadback(input) {
    return observeBound(() => outcomeBinding.observeRuntimeSettlementReadback(input));
  }

  return registerJournalProducer({
    middleware,
    freePageChangeObserver,
    extractionTrialObserver,
    snapshot,
    storageStatus,
    appendMcpTypedDecision,
    mcpTypedAttributionForRequest,
    mcpFunnelObserver,
    mcpTypedDeclaredSourceForRequest,
    observeRetainedUse,
    observeMockedSettlementBoundary,
    observeRuntimeSettlementReadback,
    causalCommerceEventProof,
    causalCommerceTaskBinding,
    // Capture metadata shares the event journal and its existing rotation.
    withJournalCapture: async work => {
      // A failed observational read/publication cannot poison commerce writes.
      // A prior canonical write failure still withholds a completed capture.
      const result = await enqueueExclusive(async () => {
        if (writerFailure) return { failure: writerFailure };
        try { return { value: await work() }; } catch (failure) { return { failure }; }
      });
      if (result.failure) throw result.failure;
      return result.value;
    },
    persistJournalCut: record => admitCommerceJournal(dataDir, async () => {
      try { return await appendEvent(record); }
      catch (error) { noteJournalFault(dataDir, ["attempts"]); throw error; }
    }),
    flush,
    paths: {
      currentPath,
      rotatedPath,
      segmentPaths,
      paidEvidencePath,
      httpDeliveryEvidencePath,
      mcpToolDeliveryPath,
      rareFunnelPath,
      rareFunnelRotatedPath,
      outcomeBindingPath: outcomeBinding.currentPath,
      outcomeBindingRotatedPath: outcomeBinding.rotatedPath,
      taskRefPath: outcomeBinding.taskRefPath,
      taskRefRotatedPath: outcomeBinding.taskRefRotatedPath,
    },
  }, dataDir, ["attempts", "task_refs", "forward", "paid_success", "http_validation", "mcp_delivery"]);
}
