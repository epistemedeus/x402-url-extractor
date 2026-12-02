import { decodePaymentRequiredHeader } from "@x402/core/http";
import { NetworkSchemaV2, PaymentRequiredV2Schema } from "@x402/core/schemas";
import { Challenge } from "mppx";

import { fetchPinnedTargetJson } from "./agent-discoverability-audit.mjs";
import {
  normalizePaymentTarget,
  PaymentOfferPreflightError,
  requestPaymentHeaders,
} from "./payment-offer-preflight.mjs";

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 128;
const HEADER_BUDGET_BYTES = 4_096;
const OPENAPI_PATH = "/openapi.json";
const AGENT_CARD_PATH = "/.well-known/agent-card.json";

const LIMITATIONS = [
  { families: [1, 8], outcome: "A specific client's header limits and installed SDK or network compatibility", nextCheck: "Replay the unpaid response in the intended client version with its real parser and chain settings." },
  { families: [2], outcome: "Caller spending cap", nextCheck: "In the owner's sandbox, inspect the spending policy before signing and test an offer above the configured cap." },
  { families: [3, 4, 7], outcome: "Overcharge, settle-once behavior and paid delivery", nextCheck: "In the owner's sandbox, reconcile the same intent and retry against settlement receipts and delivered response digests." },
  { families: [5, 11], outcome: "Facilitator and bridge response fields", nextCheck: "Compare the owner's verify and settle fixtures with the corresponding bridge outputs." },
  { families: [6], outcome: "Listing population health and verify-only versus settling endpoints", nextCheck: "Compare the exact listing with the seller's supported settlement flow in a sandbox." },
  { families: [9, 10, 12], outcome: "MPP paid retry, auth sequencing and signature verification", nextCheck: "Use maintained client fixtures with a failed verification and compare the next credential and challenge." },
  { families: [13, 14, 15, 16, 17], outcome: "Authenticated MCP initialization, tools/list schemas and cancellation or mutating POST retries", nextCheck: "Trace initialize and tools/list with a maintained client, then simulate a lost response in the owner's sandbox." },
  { families: [18, 19, 20], outcome: "Card signer identity, delegation and authenticated A2A POST or stream behavior", nextCheck: "Compare canonical card bytes across SDKs and exercise the owner's authenticated client fixtures." },
];

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function finding(code, detail, nextCheck, family = null) {
  return { code, family, detail, nextCheck };
}

function invalidTarget(error = "invalid_url") {
  const detail = "Supply one public HTTPS endpoint URL without credentials or a fragment.";
  return { ok: false, error, detail, help: { nextCheck: detail, recordURL: null } };
}

function nonPaymentStatus(status, findings) {
  if (status === 404 || status === 410 || status >= 500) {
    findings.push(finding("endpoint_unavailable", `The public GET returned HTTP ${status}.`,
      "Check the advertised route and ingress or upstream logs, then repeat an unpaid GET.", 6));
  } else if (status >= 300 && status < 400) {
    findings.push(finding("redirect_returned", `The public GET returned HTTP ${status}.`,
      "Confirm the canonical public endpoint and probe that URL directly."));
  } else if (status === 405) {
    findings.push(finding("get_not_supported", "The endpoint returned HTTP 405 for GET.",
      "Consult the declared operations and use the maintained client in the owner's sandbox."));
  } else if (status === 401 || status === 403) {
    findings.push(finding("anonymous_get_refused", `The anonymous GET returned HTTP ${status}.`,
      "Check the published auth contract and exercise a maintained authenticated client in the owner's sandbox."));
  }
}

function observeX402(header, target, findings) {
  if (header === null) return { headerBytes: null };
  const headerBytes = Buffer.byteLength(header);
  if (headerBytes >= HEADER_BUDGET_BYTES) {
    findings.push(finding("payment_required_large", `PAYMENT-REQUIRED alone uses ${headerBytes} bytes.`,
      "Move verbose examples to public discovery or the body and measure the complete HTTP response headers.", 1));
  }

  let declaration;
  try {
    declaration = decodePaymentRequiredHeader(header);
    if (!object(declaration)) throw new Error("Expected a payment declaration object");
  } catch {
    findings.push(finding("x402_malformed", "PAYMENT-REQUIRED did not decode to a JSON object.",
      "Serialize the x402 v2 declaration as base64 JSON and repeat the unpaid GET.", 8));
    return { headerBytes, parseable: false };
  }

  const version = Number.isSafeInteger(declaration.x402Version) ? declaration.x402Version : null;
  if (version !== 2) {
    findings.push(finding("x402_version_not_v2", "The header did not declare x402 version 2.",
      "Compare the seller and caller protocol versions and publish the challenge for the intended version.", 8));
    return { headerBytes, parseable: true, version };
  }

  const shape = PaymentRequiredV2Schema.safeParse(declaration);
  const accepts = Array.isArray(declaration.accepts) ? declaration.accepts : [];
  const invalidNetworkCount = accepts.filter((offer) => !NetworkSchemaV2.safeParse(offer?.network).success).length;
  if (invalidNetworkCount) {
    findings.push(finding("x402_network_format", `${invalidNetworkCount} x402 offer(s) lack a CAIP-2 network identifier.`,
      "Use the intended CAIP-2 chain ID in the x402 accept entry and compare it with the caller's network configuration.", 8));
  }
  if (!shape.success && shape.error.issues.some(({ path }) => !(path[0] === "accepts" && path[2] === "network"))) {
    findings.push(finding("x402_declaration_shape", "The x402 v2 declaration did not fit the maintained SDK's required field shape.",
      "Check the resource URL and the accept fields in the x402 v2 schema, then regenerate the challenge.", 8));
  }
  const resourceURL = URL.parse(typeof declaration.resource?.url === "string" ? declaration.resource.url : "");
  const resourceMatchesRequest = resourceURL?.origin === target.origin && resourceURL.pathname === target.pathname;
  if (!resourceURL && shape.success) {
    findings.push(finding("x402_resource_url_invalid", "The x402 resource URL is not absolute.",
      "Publish the absolute resource URL in the v2 challenge.", 8));
  } else if (resourceURL && !resourceMatchesRequest) {
    findings.push(finding("x402_resource_route_mismatch", "The x402 resource origin or path differs from the GET target.",
      "Check canonical routing and confirm that the challenge identifies the intended paid resource."));
  }
  return {
    headerBytes, parseable: true, version, sdkShape: shape.success,
    resourceMatchesRequest: resourceURL ? resourceMatchesRequest : null,
    bazaarDeclared: object(declaration.extensions) && Object.hasOwn(declaration.extensions, "bazaar"),
    acceptCount: Array.isArray(declaration.accepts) ? accepts.length : null,
    offers: accepts.slice(0, 20).map((offer) => ({
      network: NetworkSchemaV2.safeParse(offer?.network).success ? offer.network : null,
      amountAtomic: typeof offer?.amount === "string" && /^\d{1,80}$/.test(offer.amount) ? offer.amount : null,
    })),
  };
}

function observeMpp(authenticate, checkedAt, findings) {
  const schemes = authenticate.replace(/"(?:\\.|[^"\\])*"/g, '""');
  const paymentAdvertised = /(?:^|,)\s*Payment(?=\s|,|$)/i.test(schemes);
  const bearerAdvertised = /(?:^|,)\s*Bearer(?=\s|,|$)/i.test(schemes);
  if (!paymentAdvertised) return { paymentAdvertised, bearerAdvertised };

  try {
    const challenge = Challenge.deserialize(authenticate);
    if (![challenge.id, challenge.realm, challenge.method, challenge.intent].every(text) || !object(challenge.request)) {
      throw new Error("Incomplete Payment challenge");
    }
    const expired = challenge.expires === undefined ? null : Date.parse(challenge.expires) <= checkedAt;
    if (expired) {
      findings.push(finding("mpp_expired", "The first advertised Payment challenge was already expired at read time.",
        "Check server time and regenerate the Payment challenge with a usable expiry.", 12));
    }
    return { paymentAdvertised, bearerAdvertised, parseable: true, expired };
  } catch {
    findings.push(finding("mpp_challenge_shape", "The first advertised Payment challenge did not fit the maintained MPP parser.",
      "Regenerate WWW-Authenticate with the Payment scheme and its id, realm, method, intent and encoded request.", 12));
    return { paymentAdvertised, bearerAdvertised, parseable: false };
  }
}

function observeOpenApi(document, { pathname }, findings) {
  const version = typeof document.openapi === "string" && /^3\.\d{1,3}\.\d{1,3}$/.test(document.openapi) ? document.openapi : null;
  if (!version) {
    findings.push(finding("openapi_version_missing", "The public OpenAPI document did not declare an OpenAPI 3.x version.",
      "Check the document served at /openapi.json against the intended OpenAPI version."));
  }
  const path = document.paths?.[pathname];
  const exactGetDeclared = object(path?.get);
  const exactPostDeclared = object(path?.post);
  const responses = path?.get?.responses;
  const jsonSuccessSchemaDeclared = object(responses) && Object.entries(responses).some(([code, response]) =>
    /^2(?:\d\d|XX)$/.test(code) && object(response?.content) && Object.entries(response.content).some(([type, media]) =>
      type.split(";", 1)[0].trim().toLowerCase() === "application/json" &&
      (object(media?.schema) || typeof media?.schema === "boolean")));
  return { version, exactGetDeclared, exactPostDeclared, jsonSuccessSchemaDeclared };
}

function endpointURL(value) {
  const url = text(value) ? URL.parse(value) : null;
  return url?.protocol === "https:" || url?.protocol === "http:";
}

function observeAgentCard(card, _target, findings) {
  const interfaceCount = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces.length : null;
  const endpointDeclared = interfaceCount !== null
    ? card.supportedInterfaces.some((entry) => endpointURL(entry?.url) && text(entry?.protocolBinding) && text(entry?.protocolVersion))
    : endpointURL(card.url) && text(card.preferredTransport) && text(card.protocolVersion);
  const skillCount = Array.isArray(card.skills) ? card.skills.length : null;
  if (!text(card.name) || !endpointDeclared || skillCount === null) {
    findings.push(finding("agent_card_fields_missing", "The well-known JSON omits a name, usable interface declaration or skills array.",
      "Compare the card's name, protocol interface and skills with the declared A2A version."));
  }
  return {
    nameDeclared: text(card.name), endpointDeclared, interfaceCount, skillCount,
    streamingDeclared: typeof card.capabilities?.streaming === "boolean" ? card.capabilities.streaming : null,
    signatureCount: Array.isArray(card.signatures) ? card.signatures.length : null,
  };
}

async function observeDocument(path, target, readJson, inspect) {
  const findings = [];
  let document;
  try {
    document = await readJson(new URL(path, target.origin).href);
  } catch (error) {
    if (error?.code === "surface_json_invalid") {
      findings.push(finding("discovery_json_invalid", `${path} did not return a public JSON object.`,
        `Serve the intended JSON at ${path} and repeat an unpaid GET.`));
    }
    return { observation: { status: "unavailable", reason: error instanceof PaymentOfferPreflightError ? error.code : "surface_fetch_failed" }, findings };
  }
  return { observation: { status: "read", ...inspect(document, target, findings) }, findings };
}

async function probe(target, readHeaders, readJson, now) {
  const findings = [];
  let response;
  try {
    response = await readHeaders(target);
  } catch (error) {
    if (error?.code === "ssrf_rejected") return invalidTarget(error.code);
    const parserOverflow = error?.code === "target_fetch_failed" && error.message === "Parse Error: Header overflow";
    findings.push(parserOverflow
      ? finding("response_header_overflow", "The HTTP parser rejected the response headers. The PAYMENT-REQUIRED size is unknown.",
        "Inspect total HTTP response headers at the seller ingress and trim verbose declarations.")
      : finding("endpoint_read_failed", "The public GET could not obtain an HTTP response.",
        "Check public DNS and ingress from the seller side and repeat the same unpaid GET.", 6));
  }

  const checkedAt = now();
  const observations = { httpStatus: response?.status ?? null };
  if (response) {
    nonPaymentStatus(response.status, findings);
    observations.x402 = observeX402(response.headers.get("payment-required"), target, findings);
    observations.mpp = observeMpp(response.headers.get("www-authenticate") ?? "", checkedAt, findings);
    if (response.status === 402 && observations.x402.headerBytes === null && !observations.mpp.paymentAdvertised) {
      findings.push(finding("payment_header_missing", "HTTP 402 did not carry PAYMENT-REQUIRED or a Payment auth challenge.",
        "Check whether the route uses a legacy body challenge or whether ingress stripped the expected payment header."));
    }
    const [openapi, agentCard] = await Promise.all([
      observeDocument(OPENAPI_PATH, target, readJson, observeOpenApi),
      observeDocument(AGENT_CARD_PATH, target, readJson, observeAgentCard),
    ]);
    observations.openapi = openapi.observation;
    observations.agentCard = agentCard.observation;
    findings.push(...openapi.findings, ...agentCard.findings);
  }

  return { ok: true, target: { method: "GET", url: target.href }, checkedAt: new Date(checkedAt).toISOString(), observations, findings };
}

async function matchingRecords(families, lookupPublishedRecords) {
  return Promise.all(families.map(async (family) => {
    let matches;
    try {
      matches = await lookupPublishedRecords(family);
    } catch {
      return { family, status: "unresolved", reason: "corpus_unavailable", records: [] };
    }
    if (!Array.isArray(matches)) return { family, status: "unresolved", records: [] };
    const records = matches.filter((entry) => typeof entry?.unit?.id === "string" && !["local", "private"].includes(entry.unit.tier))
      .map(({ unit, recordURL }) => {
        const url = text(recordURL) ? URL.parse(recordURL) : null;
        return { unit, recordURL: url?.protocol === "https:" && !url.username && !url.password ? recordURL : null };
      });
    return records.length ? { family, status: "matched", records } : { family, status: "unresolved", records };
  }));
}

export function createCommonsDiagnose({
  readHeaders = requestPaymentHeaders,
  readJson = fetchPinnedTargetJson,
  lookupPublishedRecords = () => [],
  now = Date.now,
} = {}) {
  const cache = new Map();

  return async function diagnose(input) {
    const url = input?.url;
    if (typeof url !== "string") return invalidTarget();
    let target;
    try {
      target = normalizePaymentTarget(url);
    } catch (error) {
      return invalidTarget(error.code);
    }

    const key = target.href;
    let cached = cache.get(key);
    if (!cached || cached.expiresAt <= now()) {
      cache.delete(key);
      cached = { expiresAt: now() + CACHE_TTL_MS, report: probe(target, readHeaders, readJson, now) };
      cache.set(key, cached);
      if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
    }
    let report;
    try {
      report = structuredClone(await cached.report);
    } finally {
      const status = report?.observations?.httpStatus;
      if ((status == null || status >= 500) && cache.get(key) === cached) cache.delete(key);
    }
    if (!report.ok) return report;

    const families = [...new Set(report.findings.map(({ family }) => family).filter(Number.isInteger))];
    const recordMatches = await matchingRecords(families, lookupPublishedRecords);
    const primary = report.findings[0];
    const nextCheck = primary?.nextCheck ?? "Use a maintained client in the owner's sandbox to check any paid or authenticated operation.";
    const recordURL = recordMatches.find(({ family }) => family === primary?.family)?.records.find((record) => record.recordURL)?.recordURL ?? null;
    const detail = [primary?.detail ?? `The public GET returned HTTP ${report.observations.httpStatus}.`, nextCheck, recordURL].filter(Boolean).join(" ");

    return {
      ...report,
      detail,
      help: { nextCheck, recordURL },
      recordMatches,
      sellerClaim: { status: "unresolved" },
      limitations: LIMITATIONS.map((item) => ({ ...item, families: [...item.families], status: "not_observable_with_this_probe" })),
    };
  };
}
