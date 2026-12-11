// Zero-PII agentic attribution middleware.
// Contact: contact@neomorphic.io
// SPDX-License-Identifier: MIT

import { createHash, createPublicKey, verify as verifyEd25519 } from "node:crypto";

export class AttributionError extends Error {
  constructor(code) {
    super(code);
    this.name = "AttributionError";
    this.code = code;
  }
}

export const FORBIDDEN_PII_KEYS = Object.freeze([
  "ip",
  "email",
  "phone",
  "wallet",
  "payer",
  "payTo",
  "fromAddress",
  "toAddress",
  "source_ips",
  "creation_ip",
  "user_agent",
  "raw_query",
  "kya_sub",
  "kya_hid",
  "traceparent",
  "nonce",
  "userId",
]);

function normalizeForbiddenKey(name) {
  return String(name).toLowerCase().replace(/[_-]/g, "");
}

const FORBIDDEN_NORM = new Set(FORBIDDEN_PII_KEYS.map((key) => normalizeForbiddenKey(key)));

const JWK_PRIVATE_FIELDS = Object.freeze(["d", "p", "q", "dp", "dq", "qi", "oth", "k"]);
const ATTRIBUTION_IPV4_RE = /(?:^|[^0-9])(?:\d{1,3}\.){3}\d{1,3}(?![0-9])/;
const ATTRIBUTION_WALLET_RE = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;

export const BAGGAGE_ALLOWLIST = Object.freeze(["hop", "ref"]);

export const STRIPE_METADATA_KEYS = Object.freeze([
  "attr_first",
  "attr_last",
  "attr_mcp_client",
  "attr_landing",
  "attr_ai_flag",
  "hop",
  "ref",
  "journey_id",
  "brand",
  "stage",
  "channel",
]);

const STRIPE_METADATA_KEY_SET = new Set(STRIPE_METADATA_KEYS);
const ATTRIBUTION_VALUE_KEYS = new Set(STRIPE_METADATA_KEYS.map((key) => normalizeForbiddenKey(key)));

export const VENDOR_FEEDS = Object.freeze([
  Object.freeze({
    id: "openai-searchbot",
    org: "openai",
    role: "ai_search_crawler",
    url: "https://openai.com/searchbot.json",
  }),
  Object.freeze({
    id: "openai-chatgpt-user",
    org: "openai",
    role: "ai_live_user_agent",
    url: "https://openai.com/chatgpt-user.json",
  }),
  Object.freeze({
    id: "openai-gptbot",
    org: "openai",
    role: "ai_training_crawler",
    url: "https://openai.com/gptbot.json",
  }),
  Object.freeze({
    id: "anthropic-bots",
    org: "anthropic",
    role: "anthropic_shared",
    url: "https://claude.com/crawling/bots.json",
  }),
  Object.freeze({
    id: "anthropic-sail",
    org: "anthropic",
    role: "ai_live_user_agent",
    url: "https://claude.com/.well-known/sail",
  }),
  Object.freeze({
    id: "perplexity-bot",
    org: "perplexity",
    role: "ai_search_crawler",
    url: "https://www.perplexity.ai/perplexitybot.json",
  }),
  Object.freeze({
    id: "perplexity-user",
    org: "perplexity",
    role: "ai_live_user_agent",
    url: "https://www.perplexity.ai/perplexity-user.json",
  }),
  Object.freeze({
    id: "google-common-crawlers",
    org: "google",
    role: "ai_search_crawler",
    url: "https://developers.google.com/static/crawling/ipranges/common-crawlers.json",
  }),
  Object.freeze({
    id: "google-user-triggered",
    org: "google",
    role: "ai_live_user_agent",
    url: "https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json",
  }),
]);

const UA_CLASS_ROLE = Object.freeze({
  ClaudeBot: "ai_training_crawler",
  "Claude-User": "ai_live_user_agent",
  "Claude-SearchBot": "ai_search_crawler",
  "Claude-Agent": "ai_live_user_agent",
  GPTBot: "ai_training_crawler",
  "OAI-SearchBot": "ai_search_crawler",
  "ChatGPT-User": "ai_live_user_agent",
  PerplexityBot: "ai_search_crawler",
  "Perplexity-User": "ai_live_user_agent",
  Googlebot: "ai_search_crawler",
  "Google-Agent": "ai_live_user_agent",
});

const INVISIBLE_CLASS =
  "\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\uFEFF";
const INVISIBLE_RE = new RegExp(`[${INVISIBLE_CLASS}]`, "g");
const INVISIBLE_TEST_RE = new RegExp(`[${INVISIBLE_CLASS}]`);

const TX_RE = /^0x[0-9a-f]{64}$/;
const SETTLEMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WELL_KNOWN = "/.well-known/http-message-signatures-directory";
const DIRECTORY_BYTE_LIMIT = 64000;
const DIRECTORY_KEY_LIMIT = 100;

const REFERRER_RE =
  /^utm_source=fixture&utm_medium=fixture&fixture_click_id=(fixture-click-[a-z0-9-]{1,32})$/;
const MODERN_REVISIONS = new Set(["2026-07-28", "draft"]);

function privacy(qa) {
  return {
    rawIpStored: false,
    piiStored: false,
    qaExcluded: qa === true,
  };
}

function forbiddenKey(name) {
  const text = String(name);
  if (text.length === 0 || text.length > 128) return false;
  return FORBIDDEN_NORM.has(normalizeForbiddenKey(text));
}

function assertSafeAttributionValue(value) {
  if (typeof value !== "string") return;
  const normalized = value.normalize("NFKC");
  if (normalized.includes("@") || ATTRIBUTION_IPV4_RE.test(normalized) || ATTRIBUTION_WALLET_RE.test(normalized)) {
    throw new AttributionError("attribution_value_pii");
  }
}

function assertExistingAllowlistedMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return;
  for (const key of STRIPE_METADATA_KEYS) {
    if (!Object.hasOwn(metadata, key)) continue;
    assertSafeAttributionValue(metadata[key]);
  }
}

function jwkHasPrivateMaterial(key) {
  return !!key && typeof key === "object" && JWK_PRIVATE_FIELDS.some((field) => Object.hasOwn(key, field));
}

export function assertNoForbiddenPii(value, seen = new Set()) {
  if (value == null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenPii(item, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    if (forbiddenKey(key)) throw new AttributionError("forbidden_pii");
    if (ATTRIBUTION_VALUE_KEYS.has(normalizeForbiddenKey(key)) && typeof value[key] === "string") {
      assertSafeAttributionValue(value[key]);
    }
    assertNoForbiddenPii(value[key], seen);
  }
}

function stripInvisibles(value) {
  return value.replace(INVISIBLE_RE, "");
}

function canonicalizeVisible(value) {
  if (typeof value !== "string") throw new AttributionError("invalid_canonical_ref");
  const normalized = stripInvisibles(value.normalize("NFKC")).trim();
  if (normalized.length === 0) throw new AttributionError("invalid_canonical_ref");
  if (INVISIBLE_TEST_RE.test(normalized) || /\s/u.test(normalized)) {
    throw new AttributionError("invalid_canonical_ref");
  }
  return normalized;
}

export function canonicalTxHash(value) {
  const token = canonicalizeVisible(value).toLowerCase();
  if (!TX_RE.test(token)) throw new AttributionError("invalid_canonical_ref");
  return token;
}

export function canonicalSettlementId(value) {
  const token = canonicalizeVisible(value);
  if (!SETTLEMENT_RE.test(token)) throw new AttributionError("invalid_canonical_ref");
  if (forbiddenKey(token)) throw new AttributionError("invalid_canonical_ref");
  return token;
}

export function normalizeSettlementRefs(input) {
  if (input == null || typeof input !== "object" || Array.isArray(input)) {
    throw new AttributionError("invalid_canonical_ref");
  }
  const out = {};
  if (input.settlement_id != null && input.settlement_id !== "") {
    out.settlement_id = canonicalSettlementId(input.settlement_id);
  }
  const txSource = input.tx_hash != null && input.tx_hash !== ""
    ? input.tx_hash
    : input.transaction;
  if (txSource != null && txSource !== "") {
    out.tx_hash = canonicalTxHash(txSource);
  }
  return out;
}

export function isPilotQa(headers) {
  const value = headerValue(headers, "x-pilot-qa");
  return value === "1";
}

function headerValue(headers, name) {
  if (headers == null) return undefined;
  const want = name.toLowerCase();
  if (typeof headers.get === "function") {
    const direct = headers.get(name);
    const lower = headers.get(want);
    const picked = direct == null ? lower : direct;
    return picked == null ? undefined : String(picked).trim();
  }
  if (Array.isArray(headers)) return undefined;
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== want) continue;
    if (Array.isArray(raw)) {
      if (raw.length !== 1) return undefined;
      return String(raw[0]).trim();
    }
    if (raw == null) return undefined;
    return String(raw).trim();
  }
  return undefined;
}

function decisionBase(extra) {
  return {
    schema: "pilot.attribution-event.v1",
    accepted: false,
    isReceipt: false,
    ledger: "none",
    partition: "none",
    buyerMetrics: false,
    qaExcluded: false,
    falseEdgesAdmitted: 0,
    stage: "quote_402",
    privacy: privacy(false),
    ...extra,
  };
}

export function classifyQuote(input = {}) {
  if (input && typeof input === "object") {
    if (input.attribution) assertNoForbiddenPii(input.attribution);
    if (input.metadata) assertNoForbiddenPii(input.metadata);
  }
  const claimed = input.isReceipt === true;
  return decisionBase({
    accepted: !claimed,
    isReceipt: false,
    reason: claimed ? "false_edge_quote" : undefined,
    stage: "quote_402",
    evidenceTier: "T2_VERIFIED_OUTSIDE_USE",
    falseEdgesAdmitted: 0,
  });
}

function qaPartition(headers, input, context) {
  return isPilotQa(headers) || input.partition === "qa" || context.partition === "qa";
}

export function buildAttributionEvent(input, context = {}) {
  if (input == null || typeof input !== "object" || Array.isArray(input)) {
    throw new AttributionError("attribution_body");
  }
  if (Object.prototype.hasOwnProperty.call(input, "headers")) {
    throw new AttributionError("forbidden_pii");
  }
  assertNoForbiddenPii(input);
  const headers = context.headers;
  const qa = qaPartition(headers, input, context);
  const status = input.httpStatus ?? input.status;
  if (status === 402 || input.stage === "quote_402") {
    const quote = classifyQuote(input);
    return {
      ...quote,
      partition: qa ? "qa" : "none",
      qaExcluded: qa,
      buyerMetrics: false,
      privacy: privacy(qa),
    };
  }
  const refs = normalizeSettlementRefs(input);
  const livemode = input.livemode;
  const stripeShaped = input.payment_status != null || livemode != null || input.webhookVerified != null
    || context.webhookVerified != null;
  if (livemode === false && !qa) {
    return decisionBase({
      accepted: false,
      reason: "livemode_false",
      isReceipt: false,
      ledger: "none",
      partition: "none",
      buyerMetrics: false,
      falseEdgesAdmitted: 0,
    });
  }
  if (stripeShaped && livemode !== true && livemode !== false) {
    return decisionBase({
      accepted: false,
      reason: "livemode_missing",
      isReceipt: false,
    });
  }
  const paid = input.success === true
    || input.payment_status === "paid"
    || input.paid === true;
  const webhookOk = !stripeShaped || context.webhookVerified === true || input.webhookVerified === true;
  const structurallyVerified = paid
    && (refs.tx_hash != null || refs.settlement_id != null)
    && input.verified !== false
    && webhookOk;
  if (input.isReceipt === true && !structurallyVerified) {
    return decisionBase({
      accepted: false,
      isReceipt: false,
      reason: "false_edge_unverified",
      falseEdgesAdmitted: 0,
      ...refs,
      partition: qa || livemode === false ? "qa" : "live",
      qaExcluded: qa || livemode === false,
      privacy: privacy(qa || livemode === false),
    });
  }
  const partition = qa || livemode === false ? "qa" : "live";
  const receipt = structurallyVerified;
  return {
    schema: "pilot.attribution-event.v1",
    accepted: true,
    isReceipt: receipt,
    ledger: receipt || input.recordObservation === true ? partition : "none",
    partition,
    buyerMetrics: receipt && partition === "live",
    qaExcluded: partition === "qa",
    falseEdgesAdmitted: 0,
    stage: receipt ? "paid_settlement" : "checkout_start",
    evidenceTier: partition === "qa"
      ? "QA_EXCLUDED"
      : (receipt ? "T1_SETTLED_REVENUE" : "T2_VERIFIED_OUTSIDE_USE"),
    livemode: livemode === undefined ? undefined : livemode === true,
    privacy: privacy(partition === "qa"),
    ...refs,
  };
}

export function classifyX402Settlement(body, context = {}) {
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    throw new AttributionError("settlement_body");
  }
  if (body.attribution) assertNoForbiddenPii(body.attribution);
  if (body.metadata) assertNoForbiddenPii(body.metadata);
  const status = body.httpStatus ?? context.httpStatus ?? (body.success == null ? 402 : 200);
  if (status === 402 || body.stage === "quote_402") {
    return classifyQuote({
      httpStatus: 402,
      isReceipt: body.isReceipt,
      attribution: body.attribution,
      metadata: body.metadata,
    });
  }
  const projected = {
    success: body.success === true,
    transaction: body.transaction,
    tx_hash: body.tx_hash,
    settlement_id: body.settlement_id,
    verified: body.verified,
    isReceipt: body.isReceipt,
    httpStatus: status,
    livemode: body.livemode,
  };
  return buildAttributionEvent(projected, context);
}

export function acceptStripeSettlement(event, headers, options = {}) {
  if (event == null || typeof event !== "object" || Array.isArray(event)) {
    throw new AttributionError("stripe_event");
  }
  const obj = event.data && event.data.object && typeof event.data.object === "object"
    ? event.data.object
    : event;
  if (obj.metadata) assertNoForbiddenPii(obj.metadata);
  if (event.metadata && event.metadata !== obj.metadata) assertNoForbiddenPii(event.metadata);
  const flags = [event.livemode, obj.livemode].filter((value) => value !== undefined);
  let livemode;
  if (flags.length === 0) livemode = undefined;
  else if (flags.some((value) => value === false)) livemode = false;
  else if (flags.every((value) => value === true)) livemode = true;
  else livemode = undefined;
  const type = typeof event.type === "string" ? event.type : "";
  const paid = obj.payment_status === "paid"
    || (type === "invoice.paid" && obj.status === "paid")
    || (obj.paid === true && obj.status === "succeeded");
  return buildAttributionEvent({
    settlement_id: obj.id,
    payment_status: paid ? "paid" : obj.payment_status,
    paid,
    success: paid,
    livemode,
    verified: options.webhookVerified === true,
    webhookVerified: options.webhookVerified === true,
    httpStatus: 200,
    metadata: obj.metadata && typeof obj.metadata === "object" ? { ...obj.metadata } : undefined,
  }, { headers, webhookVerified: options.webhookVerified === true });
}

function metadataValue(value) {
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || Number.isFinite(value)) return String(value);
  throw new AttributionError("stripe_metadata");
}

export function stripeDualMetadata(fields) {
  if (fields == null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new AttributionError("stripe_metadata");
  }
  assertNoForbiddenPii(fields);
  const metadata = {};
  for (const [key, raw] of Object.entries(fields)) {
    if (!STRIPE_METADATA_KEY_SET.has(key)) throw new AttributionError("stripe_metadata");
    if (forbiddenKey(key)) throw new AttributionError("forbidden_pii");
    const value = metadataValue(raw);
    if (value.length === 0 || value.length > 500) throw new AttributionError("stripe_metadata");
    assertSafeAttributionValue(value);
    if (key === "hop" && !["0", "1", "2"].includes(value)) {
      throw new AttributionError("stripe_metadata");
    }
    if (key === "ref") {
      const ref = canonicalizeVisible(value).toLowerCase();
      if (!UUID_RE.test(ref)) throw new AttributionError("stripe_metadata");
      metadata[key] = ref;
      continue;
    }
    if (!/^[A-Za-z0-9_.:/-]{1,500}$/.test(value)) throw new AttributionError("stripe_metadata");
    metadata[key] = value;
  }
  const copy = () => ({ ...metadata });
  return {
    metadata: copy(),
    payment_intent_data: { metadata: copy() },
    subscription_data: { metadata: copy() },
    invoice_creation: { invoice_data: { metadata: copy() } },
  };
}

export function applyStripeCheckoutAttribution(params, fields) {
  const source = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  assertExistingAllowlistedMetadata(source.metadata);
  assertExistingAllowlistedMetadata(source.payment_intent_data && source.payment_intent_data.metadata);
  assertExistingAllowlistedMetadata(source.subscription_data && source.subscription_data.metadata);
  assertExistingAllowlistedMetadata(source.invoice_creation && source.invoice_creation.invoice_data && source.invoice_creation.invoice_data.metadata);
  const dual = stripeDualMetadata(fields);
  const mode = params && params.mode;
  const next = {
    ...(params && typeof params === "object" ? params : {}),
    metadata: {
      ...(params && params.metadata),
      ...dual.metadata,
    },
  };
  const mergeMetadata = (container) => ({
    ...(container && container.metadata),
    ...dual.metadata,
  });
  if (mode === "subscription") {
    return {
      ...next,
      subscription_data: {
        ...(params && params.subscription_data),
        metadata: mergeMetadata(params && params.subscription_data),
      },
    };
  }
  if (mode === "payment") {
    return {
      ...next,
      payment_intent_data: {
        ...(params && params.payment_intent_data),
        metadata: mergeMetadata(params && params.payment_intent_data),
      },
      invoice_creation: {
        enabled: true,
        ...(params && params.invoice_creation),
        invoice_data: {
          ...(params && params.invoice_creation && params.invoice_creation.invoice_data),
          metadata: mergeMetadata(params && params.invoice_creation && params.invoice_creation.invoice_data),
        },
      },
    };
  }
  return {
    ...next,
    payment_intent_data: {
      ...(params && params.payment_intent_data),
      metadata: mergeMetadata(params && params.payment_intent_data),
    },
    subscription_data: {
      ...(params && params.subscription_data),
      metadata: mergeMetadata(params && params.subscription_data),
    },
  };
}

function ipv4ToInt(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    n = ((n << 8) | value) >>> 0;
  }
  return n;
}

function expandIpv6(input) {
  if (typeof input !== "string") return null;
  let str = input.toLowerCase();
  if (str.length === 0 || str.includes("%")) return null;
  const v4 = str.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) {
    const tail = ipv4ToInt(v4[2]);
    if (tail == null) return null;
    const hi = (tail >>> 16).toString(16);
    const lo = (tail & 0xffff).toString(16);
    str = `${v4[1]}${hi}:${lo}`;
  }
  const halves = str.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (left.some((part) => part === "") || right.some((part) => part === "")) return null;
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1) {
    if (left.length !== 8) return null;
  } else if (missing < 1) return null;
  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out = (out << 16n) + BigInt(parseInt(group, 16));
  }
  return out;
}

function isBlockedV4(n) {
  const inNet = (base, bits) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (base & mask);
  };
  return inNet(ipv4ToInt("0.0.0.0"), 8)
    || inNet(ipv4ToInt("10.0.0.0"), 8)
    || inNet(ipv4ToInt("127.0.0.0"), 8)
    || inNet(ipv4ToInt("169.254.0.0"), 16)
    || inNet(ipv4ToInt("172.16.0.0"), 12)
    || inNet(ipv4ToInt("192.168.0.0"), 16);
}

function isBlockedV6(n) {
  const inNet = (base, bits) => (n >> (128n - BigInt(bits))) === (base >> (128n - BigInt(bits)));
  const loop = expandIpv6("::1");
  const unspecified = expandIpv6("::");
  if (n === loop || n === unspecified) return true;
  return inNet(expandIpv6("fc00::"), 7) || inNet(expandIpv6("fe80::"), 10);
}

function isBlockedHost(hostname) {
  const host = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  if (host.includes(":")) {
    const n = expandIpv6(host);
    if (n == null) return true;
    return isBlockedV6(n);
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const n = ipv4ToInt(host);
    if (n == null) return true;
    return isBlockedV4(n);
  }
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
}

function checkHttpsUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: "signature_agent_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "signature_agent_not_https" };
  if (url.username || url.password || url.hash || url.search) {
    return { ok: false, reason: "signature_agent_url" };
  }
  const host = url.hostname.toLowerCase();
  if (isBlockedHost(host)) return { ok: false, reason: "signature_agent_host" };
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path !== "/" && path !== WELL_KNOWN) return { ok: false, reason: "signature_agent_path" };
  return { ok: true, origin: url.origin, path, host };
}

export function parseSignatureAgent(raw) {
  if (typeof raw !== "string") {
    return { ok: false, reason: "signature_agent_absent", headerForm: "absent" };
  }
  const value = raw.replace(/^[ \t]+|[ \t]+$/g, "");
  if (value.length === 0) {
    return { ok: false, reason: "signature_agent_absent", headerForm: "absent" };
  }
  if (value.startsWith("\"") && value.endsWith("\"") && !value.slice(1, -1).includes("\"")) {
    const checked = checkHttpsUrl(value.slice(1, -1));
    if (!checked.ok) return { ok: false, reason: checked.reason, headerForm: "sf_string" };
    return {
      ok: true,
      headerForm: "sf_string",
      memberUrl: value.slice(1, -1),
      agentUrl: checked.path === WELL_KNOWN ? `${checked.origin}${checked.path}` : checked.origin,
      memberKey: null,
      host: checked.host,
    };
  }
  const dict = /^([A-Za-z*][A-Za-z0-9_.*-]*)="(https:\/\/[^"]+)"$/.exec(value);
  if (dict) {
    const checked = checkHttpsUrl(dict[2]);
    if (!checked.ok) return { ok: false, reason: checked.reason, headerForm: "dictionary" };
    return {
      ok: true,
      headerForm: "dictionary",
      memberUrl: dict[2],
      agentUrl: checked.path === WELL_KNOWN ? `${checked.origin}${checked.path}` : checked.origin,
      memberKey: dict[1],
      host: checked.host,
    };
  }
  if (value.includes("http://")) {
    return { ok: false, reason: "signature_agent_not_https", headerForm: "absent" };
  }
  return { ok: false, reason: "signature_agent_unparsed", headerForm: "absent" };
}

export function directoryUrlForAgent(agentUrl) {
  const checked = checkHttpsUrl(agentUrl);
  if (!checked.ok) throw new AttributionError(checked.reason);
  if (checked.path === WELL_KNOWN) return `${checked.origin}${WELL_KNOWN}`;
  return `${checked.origin}${WELL_KNOWN}`;
}

function jwkThumbprint(jwk) {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  return createHash("sha256").update(canonical).digest("base64url");
}

export function readDirectoryJwks(json) {
  const list = Array.isArray(json) ? json : json && Array.isArray(json.keys) ? json.keys : null;
  if (!list || list.length === 0 || list.length > DIRECTORY_KEY_LIMIT) {
    return { ok: false, reason: "directory_jwks" };
  }
  for (const key of list) {
    if (jwkHasPrivateMaterial(key)) return { ok: false, reason: "jwk_private_field" };
  }
  const keys = [];
  for (const key of list) {
    if (!key || typeof key !== "object") return { ok: false, reason: "directory_jwks" };
    if (key.kty !== "OKP" || key.crv !== "Ed25519" || typeof key.x !== "string") continue;
    let decoded;
    try {
      decoded = Buffer.from(key.x, "base64url");
    } catch {
      return { ok: false, reason: "jwk_x" };
    }
    if (decoded.length !== 32) return { ok: false, reason: "jwk_x" };
    const thumbprint = jwkThumbprint(key);
    if (key.kid != null && key.kid !== thumbprint) return { ok: false, reason: "jwk_kid" };
    keys.push({ x: key.x, crv: "Ed25519", kty: "OKP", thumbprint });
  }
  if (keys.length === 0) return { ok: false, reason: "jwk_ed25519_missing" };
  return { ok: true, keys };
}

function scanStringEnd(source, index) {
  if (source[index] !== "\"") throw new AttributionError("signature_input");
  let i = index + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === "\"") return i + 1;
    i += 1;
  }
  throw new AttributionError("signature_input");
}

function unescapeSf(value) {
  return value.replace(/\\(.)/g, "$1");
}

function parseComponentRaw(rawId) {
  if (rawId[0] !== "\"") throw new AttributionError("signature_input");
  const end = scanStringEnd(rawId, 0);
  const name = unescapeSf(rawId.slice(1, end - 1));
  let i = end;
  const params = {};
  while (i < rawId.length && rawId[i] === ";") {
    i += 1;
    const keyStart = i;
    while (i < rawId.length && rawId[i] !== "=" && rawId[i] !== ";") i += 1;
    const key = rawId.slice(keyStart, i);
    if (!key) throw new AttributionError("signature_input");
    if (rawId[i] === "=") {
      i += 1;
      if (rawId[i] === "\"") {
        const stop = scanStringEnd(rawId, i);
        params[key] = unescapeSf(rawId.slice(i + 1, stop - 1));
        i = stop;
      } else {
        const valueStart = i;
        while (i < rawId.length && rawId[i] !== ";") i += 1;
        params[key] = rawId.slice(valueStart, i);
      }
    } else {
      params[key] = true;
    }
  }
  if (i !== rawId.length) throw new AttributionError("signature_input");
  return { name, params, rawId };
}

function parseInnerList(paramsRaw) {
  if (paramsRaw[0] !== "(") throw new AttributionError("signature_input");
  let i = 1;
  const components = [];
  while (i < paramsRaw.length) {
    while (paramsRaw[i] === " ") i += 1;
    if (paramsRaw[i] === ")") return components;
    if (paramsRaw[i] !== "\"") throw new AttributionError("signature_input");
    const start = i;
    i = scanStringEnd(paramsRaw, i);
    while (i < paramsRaw.length && paramsRaw[i] === ";") {
      i += 1;
      while (
        i < paramsRaw.length
        && paramsRaw[i] !== "="
        && paramsRaw[i] !== ";"
        && paramsRaw[i] !== " "
        && paramsRaw[i] !== ")"
      ) i += 1;
      if (paramsRaw[i] === "=") {
        i += 1;
        if (paramsRaw[i] === "\"") i = scanStringEnd(paramsRaw, i);
        else if (paramsRaw[i] === ":") {
          const stop = paramsRaw.indexOf(":", i + 1);
          if (stop < 0) throw new AttributionError("signature_input");
          i = stop + 1;
        } else {
          while (i < paramsRaw.length && paramsRaw[i] !== ";" && paramsRaw[i] !== " " && paramsRaw[i] !== ")") {
            i += 1;
          }
        }
      }
    }
    components.push(parseComponentRaw(paramsRaw.slice(start, i)));
  }
  throw new AttributionError("signature_input");
}

function parseParameterTail(tail) {
  const out = {};
  let i = 0;
  const source = tail.trim();
  while (i < source.length) {
    if (source[i] !== ";") throw new AttributionError("signature_input");
    i += 1;
    const keyStart = i;
    while (i < source.length && source[i] !== "=" && source[i] !== ";") i += 1;
    const key = source.slice(keyStart, i);
    if (!key) throw new AttributionError("signature_input");
    if (source[i] !== "=") {
      out[key] = true;
      continue;
    }
    i += 1;
    if (source[i] === "\"") {
      const stop = scanStringEnd(source, i);
      out[key] = unescapeSf(source.slice(i + 1, stop - 1));
      i = stop;
    } else {
      const valueStart = i;
      while (i < source.length && source[i] !== ";") i += 1;
      out[key] = source.slice(valueStart, i);
    }
  }
  return out;
}

function parseSfDictionaryMember(source) {
  const text = source.trim();
  if (text.length > 16384) throw new AttributionError("signature_input");
  let i = 0;
  if (!/[A-Za-z*]/.test(text[i] || "")) throw new AttributionError("signature_input");
  i += 1;
  while (i < text.length && /[A-Za-z0-9!#$%&'*+\-.^_`|~]/.test(text[i])) i += 1;
  const label = text.slice(0, i);
  if (text[i] !== "=") throw new AttributionError("signature_input");
  const valueStart = i + 1;
  if (text[valueStart] === "(") {
    let depth = 0;
    let j = valueStart;
    let inString = false;
    while (j < text.length) {
      const ch = text[j];
      if (inString) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === "\"") inString = false;
        j += 1;
        continue;
      }
      if (ch === "\"") {
        inString = true;
        j += 1;
        continue;
      }
      if (ch === "(") depth += 1;
      if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          j += 1;
          break;
        }
      }
      j += 1;
    }
    const paramsEnd = (() => {
      let k = j;
      while (k < text.length && text[k] === " ") k += 1;
      if (text[k] !== ";") return j;
      while (k < text.length) {
        if (text[k] !== ";") break;
        k += 1;
        while (k < text.length && text[k] !== "=" && text[k] !== ";") k += 1;
        if (text[k] === "=") {
          k += 1;
          if (text[k] === "\"") k = scanStringEnd(text, k);
          else while (k < text.length && text[k] !== ";") k += 1;
        }
      }
      return k;
    })();
    const paramsRaw = text.slice(valueStart, paramsEnd).trim();
    const close = paramsRaw.indexOf(")");
    const components = parseInnerList(paramsRaw.slice(0, close + 1));
    const parameters = parseParameterTail(paramsRaw.slice(close + 1));
    return { label, kind: "inner", paramsRaw, components, parameters };
  }
  if (text[valueStart] === ":") {
    const end = text.indexOf(":", valueStart + 1);
    if (end < 0) throw new AttributionError("signature_input");
    return { label, kind: "bytes", bytes: text.slice(valueStart + 1, end) };
  }
  throw new AttributionError("signature_input");
}

function componentValue(component, ctx) {
  if (component.name === "@authority") return ctx.authority;
  if (component.name === "@method") return ctx.method;
  if (component.name === "@path") return ctx.path;
  if (component.name === "@query") {
    if (ctx.query == null || ctx.query === "") return "?";
    return ctx.query.startsWith("?") ? ctx.query : `?${ctx.query}`;
  }
  if (component.name === "signature-agent") {
    if (component.params.key) {
      if (ctx.agent.memberKey !== component.params.key) {
        throw new AttributionError("signature_agent_key");
      }
      return `"${ctx.agent.memberUrl}"`;
    }
    return ctx.signatureAgentRaw;
  }
  throw new AttributionError("unsupported_component");
}

function integerParam(value) {
  if (typeof value !== "string" || !/^[0-9]{1,12}$/.test(value)) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) return null;
  return number;
}

export function ed25519JwkThumbprint(jwk) {
  if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    throw new AttributionError("jwk_x");
  }
  if (jwkHasPrivateMaterial(jwk)) throw new AttributionError("jwk_private_field");
  return jwkThumbprint(jwk);
}

export function buildWebBotAuthBase(request, options = {}) {
  const prepared = prepareWebBotAuth(request, {
    requireSignature: false,
    now: options.now,
    clockSkewSeconds: options.clockSkewSeconds,
  });
  if (!prepared.ok) throw new AttributionError(prepared.reason);
  return prepared.base;
}

function prepareWebBotAuth(request, options = {}) {
  if (request == null || typeof request !== "object") {
    return { ok: false, reason: "request" };
  }
  const headers = request.headers || {};
  const signatureAgentRaw = headerValue(headers, "signature-agent");
  const signatureInputRaw = headerValue(headers, "signature-input");
  const signatureRaw = headerValue(headers, "signature");
  if (signatureAgentRaw == null) return { ok: false, reason: "signature_agent_absent" };
  const agent = parseSignatureAgent(signatureAgentRaw);
  if (!agent.ok) return { ok: false, reason: agent.reason, headerForm: agent.headerForm };
  if (signatureInputRaw == null) return { ok: false, reason: "signature_input_absent" };
  let member;
  try {
    member = parseSfDictionaryMember(signatureInputRaw);
  } catch (error) {
    if (error instanceof AttributionError) return { ok: false, reason: error.code };
    return { ok: false, reason: "signature_input" };
  }
  if (member.kind !== "inner") return { ok: false, reason: "signature_input" };
  const tag = member.parameters.tag;
  if (tag !== "web-bot-auth") return { ok: false, reason: "tag" };
  const created = integerParam(member.parameters.created);
  const expires = integerParam(member.parameters.expires);
  if (created == null || expires == null || expires <= created) {
    return { ok: false, reason: "signature_window" };
  }
  const now = Number.isSafeInteger(options.now) ? options.now : Math.floor(Date.now() / 1000);
  const skew = Number.isSafeInteger(options.clockSkewSeconds) ? options.clockSkewSeconds : 60;
  if (created > now + skew) return { ok: false, reason: "created_future" };
  if (now > expires + skew) return { ok: false, reason: "expired" };
  const alg = member.parameters.alg;
  if (alg != null && String(alg).toLowerCase() !== "ed25519") return { ok: false, reason: "alg" };
  if (typeof member.parameters.keyid !== "string" || member.parameters.keyid.length === 0) {
    return { ok: false, reason: "keyid" };
  }
  const names = new Set(member.components.map((component) => component.name));
  if (!names.has("@authority") || !names.has("signature-agent")) {
    return { ok: false, reason: "signature_agent_not_covered" };
  }
  const authority = typeof request.authority === "string" ? request.authority.toLowerCase() : "";
  const method = typeof request.method === "string" ? request.method.toUpperCase() : "";
  const path = typeof request.path === "string" ? request.path : "";
  if (!authority || authority.includes(" ") || !method || !path.startsWith("/")) {
    return { ok: false, reason: "request_target" };
  }
  const ctx = {
    authority,
    method,
    path,
    query: request.query,
    agent,
    signatureAgentRaw,
  };
  let lines;
  try {
    lines = member.components.map((component) => {
      const value = componentValue(component, ctx);
      return `${component.rawId}: ${value}`;
    });
  } catch (error) {
    if (error instanceof AttributionError) return { ok: false, reason: error.code };
    return { ok: false, reason: "signature_base" };
  }
  lines.push(`"@signature-params": ${member.paramsRaw}`);
  const base = `${lines.join("\n")}\n`;
  let signatureBytes = null;
  if (options.requireSignature !== false) {
    if (signatureRaw == null) return { ok: false, reason: "signature_absent" };
    let signatureMember;
    try {
      signatureMember = parseSfDictionaryMember(signatureRaw);
    } catch (error) {
      if (error instanceof AttributionError) return { ok: false, reason: error.code };
      return { ok: false, reason: "signature" };
    }
    if (signatureMember.kind !== "bytes" || signatureMember.label !== member.label) {
      return { ok: false, reason: "signature" };
    }
    signatureBytes = Buffer.from(signatureMember.bytes, "base64");
    if (signatureBytes.length !== 64) return { ok: false, reason: "signature" };
  }
  return {
    ok: true,
    base,
    keyid: member.parameters.keyid,
    headerForm: agent.headerForm,
    agentUrl: agent.agentUrl,
    host: agent.host,
    signatureBytes,
    directoryUrl: directoryUrlForAgent(agent.agentUrl),
  };
}

function orgForHost(host) {
  const name = host.toLowerCase();
  if (name === "chatgpt.com" || name === "openai.com" || name.endsWith(".openai.com")) return "openai";
  if (name === "agent.bot.goog" || name === "google.com" || name.endsWith(".google.com")) return "google";
  if (name === "claude.com" || name === "anthropic.com" || name.endsWith(".anthropic.com")) return "anthropic";
  if (name === "perplexity.ai" || name.endsWith(".perplexity.ai")) return "perplexity";
  return null;
}

function redirectRefused(status, response) {
  if (response && response.type === "opaqueredirect") return true;
  if (status === 0) return true;
  return status >= 300 && status < 400;
}

export async function fetchSignatureDirectory(agentUrl, options = {}) {
  let directoryUrl;
  try {
    directoryUrl = directoryUrlForAgent(agentUrl);
  } catch (error) {
    if (error instanceof AttributionError) return { ok: false, reason: error.code };
    return { ok: false, reason: "signature_agent_url" };
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, reason: "directory_fetch", directoryUrl };
  let response;
  try {
    response = await fetchImpl(directoryUrl, {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "application/http-message-signatures-directory+json, application/json",
      },
    });
  } catch (error) {
    const message = String(error && error.message ? error.message : "");
    if (/redirect/i.test(message)) return { ok: false, reason: "redirect_refused", directoryUrl };
    return { ok: false, reason: "directory_fetch", directoryUrl };
  }
  const status = Number(response && response.status);
  if (redirectRefused(status, response)) {
    return { ok: false, reason: "redirect_refused", directoryUrl, status };
  }
  if (status !== 200) return { ok: false, reason: "directory_status", directoryUrl, status };
  const text = typeof response.text === "function"
    ? await response.text()
    : (typeof response.bodyText === "string" ? response.bodyText : "");
  if (typeof text !== "string" || text.length === 0 || text.length > DIRECTORY_BYTE_LIMIT) {
    return { ok: false, reason: "directory_too_large", directoryUrl };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "directory_json", directoryUrl };
  }
  const keys = readDirectoryJwks(json);
  if (!keys.ok) return { ok: false, reason: keys.reason, directoryUrl };
  return { ok: true, directoryUrl, keys: keys.keys };
}

export async function verifyWebBotAuth(request, options = {}) {
  const prepared = prepareWebBotAuth(request, {
    now: options.now,
    clockSkewSeconds: options.clockSkewSeconds,
    requireSignature: true,
  });
  if (!prepared.ok) {
    return {
      verified: false,
      reason: prepared.reason,
      headerForm: prepared.headerForm || "absent",
      isReceipt: false,
      falseEdgesAdmitted: 0,
    };
  }
  const directory = await fetchSignatureDirectory(prepared.agentUrl, options);
  if (!directory.ok) {
    return {
      verified: false,
      reason: directory.reason,
      headerForm: prepared.headerForm,
      agentHost: prepared.host,
      isReceipt: false,
      falseEdgesAdmitted: 0,
    };
  }
  const key = directory.keys.find((item) => item.thumbprint === prepared.keyid);
  if (!key) {
    return {
      verified: false,
      reason: "keyid",
      headerForm: prepared.headerForm,
      agentHost: prepared.host,
      isReceipt: false,
      falseEdgesAdmitted: 0,
    };
  }
  const publicKey = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: key.x },
    format: "jwk",
  });
  const verified = verifyEd25519(null, Buffer.from(prepared.base), publicKey, prepared.signatureBytes);
  return {
    verified: verified === true,
    reason: verified ? undefined : "bad_signature",
    headerForm: prepared.headerForm,
    agentHost: prepared.host,
    verifiedBotOrg: verified ? orgForHost(prepared.host) : null,
    keyid: prepared.keyid,
    isReceipt: false,
    falseEdgesAdmitted: 0,
    privacy: privacy(false),
  };
}

function collectPrefixes(body, into) {
  if (typeof body === "string") {
    into.push(body);
    return;
  }
  if (!body || typeof body !== "object") return;
  if (Array.isArray(body)) {
    for (const item of body) collectPrefixes(item, into);
    return;
  }
  const direct = body.ipv4Prefix || body.ipv6Prefix || body.cidr || body.prefix;
  if (typeof direct === "string") into.push(direct);
  if (Array.isArray(body.prefixes)) collectPrefixes(body.prefixes, into);
  if (Array.isArray(body.cidrs)) collectPrefixes(body.cidrs, into);
  if (body.ip_ranges && typeof body.ip_ranges === "object") {
    collectPrefixes(body.ip_ranges.ipv4, into);
    collectPrefixes(body.ip_ranges.ipv6, into);
  }
}

export function parseVendorFeed(body) {
  const prefixes = [];
  collectPrefixes(body, prefixes);
  return prefixes.filter((prefix) => typeof prefix === "string" && prefix.includes("/"));
}

function prefixMatch(address, cidr) {
  const slash = cidr.indexOf("/");
  if (slash <= 0 || cidr.indexOf("/", slash + 1) !== -1) return false;
  const base = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  if (!Number.isInteger(bits)) return false;
  if (address.includes(":") || base.includes(":")) {
    const ipN = expandIpv6(address);
    const baseN = expandIpv6(base);
    if (ipN == null || baseN == null || bits < 0 || bits > 128) return false;
    if (bits === 0) return true;
    const shift = 128n - BigInt(bits);
    return (ipN >> shift) === (baseN >> shift);
  }
  const ipN = ipv4ToInt(address);
  const baseN = ipv4ToInt(base);
  if (ipN == null || baseN == null || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipN & mask) === (baseN & mask);
}

export function matchVendorCidr(address, tables, options = {}) {
  const unmatched = {
    verifiedBotOrg: "unverified",
    feedId: null,
    actorClass: null,
    matched: false,
  };
  if (typeof address !== "string" || !Array.isArray(tables)) return unmatched;
  const uaClass = options && typeof options.uaClass === "string" ? options.uaClass : null;
  if (uaClass != null && !Object.prototype.hasOwnProperty.call(UA_CLASS_ROLE, uaClass)) {
    return unmatched;
  }
  let best = null;
  let bestBits = -1;
  for (const table of tables) {
    if (!table || typeof table !== "object" || !Array.isArray(table.prefixes)) continue;
    for (const prefix of table.prefixes) {
      if (typeof prefix !== "string") continue;
      if (!prefixMatch(address, prefix)) continue;
      const bits = Number(prefix.slice(prefix.indexOf("/") + 1));
      if (bits >= bestBits) {
        bestBits = bits;
        best = table;
      }
    }
  }
  if (!best) return unmatched;
  let actorClass = best.role || null;
  if (uaClass && (best.org === "anthropic" || best.id === "anthropic-bots" || best.id === "anthropic-sail")) {
    actorClass = UA_CLASS_ROLE[uaClass];
  }
  return {
    verifiedBotOrg: best.org || "unverified",
    feedId: best.id || null,
    actorClass,
    matched: true,
  };
}

export async function loadVendorFeeds(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const tables = [];
  const failures = [];
  for (const feed of VENDOR_FEEDS) {
    let response;
    try {
      response = await fetchImpl(feed.url, {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json" },
      });
    } catch (error) {
      const message = String(error && error.message ? error.message : "");
      failures.push({
        id: feed.id,
        reason: /redirect/i.test(message) ? "redirect_refused" : "feed_fetch",
      });
      continue;
    }
    const status = Number(response && response.status);
    if (redirectRefused(status, response)) {
      failures.push({ id: feed.id, reason: "redirect_refused" });
      continue;
    }
    if (status !== 200) {
      failures.push({ id: feed.id, reason: "feed_status" });
      continue;
    }
    const text = typeof response.text === "function" ? await response.text() : response.bodyText;
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      failures.push({ id: feed.id, reason: "feed_json" });
      continue;
    }
    tables.push({
      id: feed.id,
      org: feed.org,
      role: feed.role,
      prefixes: parseVendorFeed(json),
    });
  }
  return {
    tables,
    failures,
    match(address, matchOptions) {
      return matchVendorCidr(address, tables, matchOptions);
    },
  };
}

function normalizeHop(value) {
  const token = typeof value === "number" && Number.isInteger(value)
    ? String(value)
    : (typeof value === "string" ? canonicalizeVisible(value) : null);
  if (token == null) return null;
  if (!["0", "1", "2"].includes(token)) return null;
  return Number(token);
}

export function readMcpBaggage(params) {
  const baggage = params && params._meta ? params._meta.baggage : undefined;
  if (baggage == null) return { hop: null, ref: null };
  if (typeof baggage !== "object" || Array.isArray(baggage)) {
    throw new AttributionError("baggage_rejected");
  }
  assertNoForbiddenPii(baggage);
  for (const key of Object.keys(baggage)) {
    if (key !== "hop" && key !== "ref") throw new AttributionError("baggage_unknown_key");
  }
  let hop = null;
  if (Object.prototype.hasOwnProperty.call(baggage, "hop")) {
    hop = normalizeHop(baggage.hop);
    if (hop == null) throw new AttributionError("baggage_hop");
  }
  let ref = null;
  if (Object.prototype.hasOwnProperty.call(baggage, "ref")) {
    if (typeof baggage.ref !== "string") throw new AttributionError("baggage_ref");
    ref = canonicalizeVisible(baggage.ref).toLowerCase();
    if (!UUID_RE.test(ref)) throw new AttributionError("baggage_ref");
  }
  return { hop, ref };
}

export function propagateMcpBaggage(baggage, options = {}) {
  const parsed = readMcpBaggage({ _meta: { baggage } });
  let hop = parsed.hop;
  if (options.nextHop != null) {
    hop = normalizeHop(options.nextHop);
    if (hop == null) throw new AttributionError("baggage_hop");
  }
  const out = {};
  if (hop != null) out.hop = hop;
  if (parsed.ref != null) out.ref = parsed.ref;
  const propagated = { _meta: { baggage: out } };
  assertNoForbiddenPii(propagated);
  return propagated;
}

export function summarizeHops(hops) {
  if (!Array.isArray(hops) || hops.length < 1 || hops.length > 8) {
    throw new AttributionError("hops");
  }
  const sorted = [...hops].sort((a, b) => (a.sequence - b.sequence) || String(a.hop_id).localeCompare(String(b.hop_id)));
  const touches = [];
  const gscPages = [];
  const mcpPages = [];
  const playClicks = [];
  const mcpClicks = [];
  let claims = 0;
  let bare = 0;
  let ignored = 0;
  let identity = 0;
  let settlementEvents = 0;
  let gscPresent = false;
  for (const hop of sorted) {
    if (!hop || typeof hop !== "object") throw new AttributionError("hops");
    if (hop.kind === "gsc_generative_ai") {
      gscPresent = true;
      if (hop.page) gscPages.push(hop.page);
    } else if (hop.kind === "play_install_referrer" && hop.response_name === "OK") {
      const match = REFERRER_RE.exec(hop.install_referrer || "");
      if (!match) throw new AttributionError("play_referrer");
      playClicks.push(match[1]);
      touches.push(hop.hop_id);
    } else if (hop.kind === "web_bot_auth") {
      claims += 1;
      if (hop.form === "bare_string" || hop.form === "sf_string") bare += 1;
      if (hop.identity_attached === true) identity += 1;
    } else if (hop.kind === "settlement_shape") {
      if (hop.event_observed === true) settlementEvents += 1;
    } else if (hop.kind === "mcp_correlation") {
      if (hop.landing_page) mcpPages.push(hop.landing_page);
      if (hop.click_id) mcpClicks.push(hop.click_id);
      if (hop.protocol_revision === "2025-11-25" && hop.session_header) touches.push(hop.hop_id);
      else if (MODERN_REVISIONS.has(hop.protocol_revision) && hop.explicit_handle) touches.push(hop.hop_id);
      if (MODERN_REVISIONS.has(hop.protocol_revision) && hop.session_header) ignored += 1;
    } else {
      throw new AttributionError("hop_kind");
    }
  }
  const pageApplicable = gscPages.length > 0 && mcpPages.length > 0;
  const clickApplicable = playClicks.length > 0 && mcpClicks.length > 0;
  const count = touches.length;
  return {
    touch_count: count,
    earliest_touch: touches[0] || null,
    latest_touch: touches[count - 1] || null,
    equal_weight: touches.map((hopId) => ({ hop_id: hopId, numerator: 1, denominator: count })),
    page_string_match: pageApplicable ? gscPages.some((page) => mcpPages.includes(page)) : null,
    gsc_page_is_aggregate: gscPresent,
    click_id_string_match: clickApplicable ? playClicks.some((click) => mcpClicks.includes(click)) : null,
    signature_agent_claims: claims,
    signature_agent_bare_string: bare,
    identity_attached: identity,
    settlement_events: settlementEvents,
    session_headers_ignored: ignored,
    isReceipt: false,
    falseEdgesAdmitted: 0,
    closed_attribution: false,
  };
}

const LEDGER_FIELDS = [
  "schema",
  "accepted",
  "isReceipt",
  "ledger",
  "partition",
  "buyerMetrics",
  "qaExcluded",
  "falseEdgesAdmitted",
  "stage",
  "evidenceTier",
  "livemode",
  "privacy",
  "settlement_id",
  "tx_hash",
  "reason",
];

export function createLedger() {
  const rows = [];
  return {
    commit(record) {
      if (record == null || typeof record !== "object") throw new AttributionError("attribution_body");
      assertNoForbiddenPii(record);
      if (record.httpStatus === 402 || record.stage === "quote_402") {
        if (record.isReceipt === true) throw new AttributionError("false_edge_quote");
      }
      const refs = normalizeSettlementRefs(record);
      const qa = record.partition === "qa" || record.qaExcluded === true;
      if (record.livemode === false && !qa) throw new AttributionError("livemode_false");
      const partition = qa ? "qa" : "live";
      if (partition === "live" && record.isReceipt === true && record.livemode === false) {
        throw new AttributionError("livemode_false");
      }
      const receipt = record.isReceipt === true && (refs.tx_hash != null || refs.settlement_id != null) && !(record.livemode === false && !qa);
      const stored = {};
      for (const field of LEDGER_FIELDS) {
        if (record[field] !== undefined && field !== "settlement_id" && field !== "tx_hash") {
          stored[field] = record[field];
        }
      }
      stored.schema = "pilot.attribution-event.v1";
      stored.settlement_id = refs.settlement_id;
      stored.tx_hash = refs.tx_hash;
      stored.partition = partition;
      stored.ledger = partition;
      stored.qaExcluded = partition === "qa";
      stored.isReceipt = receipt;
      stored.buyerMetrics = receipt && partition === "live";
      stored.falseEdgesAdmitted = 0;
      stored.privacy = privacy(partition === "qa");
      if (stored.livemode === false && partition !== "qa") throw new AttributionError("livemode_false");
      const key = `${partition}:${stored.tx_hash || ""}:${stored.settlement_id || ""}:${stored.isReceipt ? "1" : "0"}`;
      const existing = rows.find((row) => row.key === key);
      if (existing) return existing.publicRow;
      rows.push({ key, publicRow: stored });
      return stored;
    },
    buyerMetrics() {
      return rows
        .map((row) => row.publicRow)
        .filter((row) => row.buyerMetrics === true && row.partition === "live" && row.qaExcluded !== true && row.isReceipt === true && row.livemode !== false);
    },
    qaRows() {
      return rows.map((row) => row.publicRow).filter((row) => row.partition === "qa");
    },
    falseEdgesAdmitted() {
      return 0;
    },
  };
}

export function createAttributionMiddleware(options = {}) {
  return function agenticAttribution(req, res, next) {
    try {
      const headers = req && req.headers ? req.headers : {};
      const qa = isPilotQa(headers);
      const body = req && req.body && typeof req.body === "object" ? req.body : null;
      let baggage = { hop: null, ref: null };
      if (body && body._meta && body._meta.baggage) baggage = readMcpBaggage(body);
      else if (body && body.params && body.params._meta) baggage = readMcpBaggage(body.params);
      let verifiedBotOrg = null;
      let actorClass = null;
      let feedId = null;
      if (typeof options.resolveAddress === "function" && Array.isArray(options.vendorTables)) {
        const address = options.resolveAddress(req);
        if (typeof address === "string" && address.length > 0) {
          const match = matchVendorCidr(address, options.vendorTables, options.matchOptions || {});
          verifiedBotOrg = match.verifiedBotOrg;
          actorClass = match.actorClass;
          feedId = match.feedId;
        }
      }
      const status = body && (body.httpStatus === 402 || body.stage === "quote_402")
        ? 402
        : (res && res.statusCode === 402 ? 402 : null);
      const quote = status === 402 ? classifyQuote({ httpStatus: 402, isReceipt: body && body.isReceipt }) : null;
      const record = {
        schema: "pilot.attribution-event.v1",
        accepted: quote ? quote.accepted : true,
        isReceipt: false,
        ledger: "none",
        partition: qa ? "qa" : "live",
        buyerMetrics: false,
        qaExcluded: qa,
        falseEdgesAdmitted: 0,
        stage: quote ? "quote_402" : "discovery_read",
        evidenceTier: qa ? "QA_EXCLUDED" : "T4_VERIFIED_BOT_CRAWL",
        verifiedBotOrg,
        actorClass,
        feedId,
        baggage,
        brand: typeof options.brand === "string" ? options.brand : undefined,
        reason: quote ? quote.reason : undefined,
        privacy: privacy(qa),
      };
      assertNoForbiddenPii(record);
      if (req && typeof req === "object") req.attribution = record;
      if (typeof options.onRecord === "function") options.onRecord(record);
      if (typeof next === "function") next();
      return record;
    } catch (error) {
      if (typeof next === "function") {
        next(error);
        return undefined;
      }
      throw error;
    }
  };
}

export const SETTLEMENT_ENTRYPOINTS = Object.freeze([
  "canonicalSettlementId",
  "canonicalTxHash",
  "normalizeSettlementRefs",
  "classifyX402Settlement",
  "acceptStripeSettlement",
  "buildAttributionEvent",
  "createLedger",
]);
