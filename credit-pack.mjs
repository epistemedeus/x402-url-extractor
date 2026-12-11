import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  CREDIT_ALLOWED_ROUTES,
  CREDIT_PACK_BALANCE_PATH,
  CREDIT_PACK_CALLS,
  CREDIT_PACK_DESCRIPTION,
  CREDIT_PACK_PATH,
  CREDIT_PACK_PRICE_USD,
  CREDIT_PACK_SKU,
  CREDIT_PACK_TAGS,
  CREDIT_PACK_TTL_MS,
  CREDIT_REMAINING_HEADER,
  CREDIT_USAGE_HEADER,
} from "./bazaar-buyer-copy.mjs";

// Signing secret, in order: CREDIT_TOKEN_SECRET, then PAYWALL_SECRET, then a
// random secret generated for this process. The ephemeral secret is for local
// dev and tests only. Tokens signed with it fail closed after a restart, and
// this module never embeds a production secret.

export {
  CREDIT_ALLOWED_ROUTES,
  CREDIT_PACK_BALANCE_PATH,
  CREDIT_PACK_CALLS,
  CREDIT_PACK_DESCRIPTION,
  CREDIT_PACK_PATH,
  CREDIT_PACK_PRICE_USD,
  CREDIT_PACK_SKU,
  CREDIT_PACK_TAGS,
  CREDIT_PACK_TTL_MS,
  CREDIT_REMAINING_HEADER,
  CREDIT_USAGE_HEADER,
};

const CREDIT_ID_PATTERN = /^cp_[0-9a-f]{32}$/;
const STORE_FILE = "credit-packs.json";

export function resolveCreditTokenSecret(env = process.env) {
  const configured = String(env.CREDIT_TOKEN_SECRET || "").trim();
  if (configured) return { secret: configured, source: "CREDIT_TOKEN_SECRET" };
  const paywall = String(env.PAYWALL_SECRET || "").trim();
  if (paywall) return { secret: paywall, source: "PAYWALL_SECRET" };
  return { secret: randomBytes(32).toString("base64url"), source: "ephemeral" };
}

export const CREDIT_PACK_OUTPUT_EXAMPLE = Object.freeze({
  ok: true,
  charged: true,
  sku: CREDIT_PACK_SKU,
  credit_id: "cp_0123456789abcdef0123456789abcdef",
  remaining: CREDIT_PACK_CALLS,
  allowed_routes: [...CREDIT_ALLOWED_ROUTES],
  expires_at: "2027-03-11T00:00:00.000Z",
  usage_header: CREDIT_USAGE_HEADER,
  balance_url: CREDIT_PACK_BALANCE_PATH,
  credit_token: "v1.example.signature",
});

export function creditPackOutputSchema() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      charged: { type: "boolean" },
      sku: { type: "string", const: CREDIT_PACK_SKU },
      credit_id: { type: "string" },
      remaining: { type: "integer" },
      allowed_routes: { type: "array", items: { type: "string" } },
      expires_at: { type: "string" },
      usage_header: { type: "string" },
      balance_url: { type: "string" },
      credit_token: { type: "string" },
    },
    required: ["ok", "sku", "credit_id", "remaining", "allowed_routes", "expires_at", "usage_header", "balance_url", "credit_token"],
  };
}

function canonicalPayload(fields) {
  return JSON.stringify({
    v: 1,
    credit_id: fields.credit_id,
    sku: CREDIT_PACK_SKU,
    initial: CREDIT_PACK_CALLS,
    allowed_routes: [...CREDIT_ALLOWED_ROUTES],
    expires_at: fields.expires_at,
  });
}

function sign(secret, payloadJson) {
  return createHmac("sha256", secret).update(payloadJson).digest();
}

function issueToken(secret, payloadJson) {
  return `v1.${Buffer.from(payloadJson).toString("base64url")}.${sign(secret, payloadJson).toString("base64url")}`;
}

function payloadHash(payloadJson) {
  return createHash("sha256").update(payloadJson).digest("hex");
}

function sameBytes(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function sameHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function readToken(secret, token) {
  if (typeof token !== "string" || token.length === 0 || token.length > 2000 || token !== token.trim()) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || parts.some((part) => part.length === 0)) return null;
  let payloadJson;
  let signature;
  try {
    payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
    signature = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }
  const expected = sign(secret, payloadJson);
  if (!sameBytes(signature, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (canonicalPayload(payload) !== payloadJson) return null;
  if (!CREDIT_ID_PATTERN.test(payload.credit_id)) return null;
  if (Number.isNaN(Date.parse(payload.expires_at))) return null;
  return { payload, payloadJson };
}

function validRecord(record) {
  return record
    && typeof record.payloadHash === "string"
    && /^[0-9a-f]{64}$/.test(record.payloadHash)
    && Number.isInteger(record.remaining)
    && record.remaining >= 0
    && record.remaining <= CREDIT_PACK_CALLS
    && typeof record.expiresAt === "string"
    && Array.isArray(record.allowedRoutes)
    && record.allowedRoutes.length === CREDIT_ALLOWED_ROUTES.length
    && record.allowedRoutes.every((route, index) => route === CREDIT_ALLOWED_ROUTES[index]);
}

export function createCreditPackStore({
  secret,
  secretSource = "provided",
  dataDir = null,
  now = () => Date.now(),
  ttlMs = CREDIT_PACK_TTL_MS,
} = {}) {
  const resolved = secret ? { secret, source: secretSource } : resolveCreditTokenSecret();
  const filePath = dataDir ? join(dataDir, STORE_FILE) : null;
  const records = new Map();

  if (filePath && existsSync(filePath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      throw new Error("credit pack store is unreadable");
    }
    if (parsed?.v !== 1 || !parsed.credits || typeof parsed.credits !== "object" || Array.isArray(parsed.credits)) {
      throw new Error("credit pack store is unreadable");
    }
    for (const [id, record] of Object.entries(parsed.credits)) {
      if (!CREDIT_ID_PATTERN.test(id) || !validRecord(record)) throw new Error("credit pack store is unreadable");
      records.set(id, {
        payloadHash: record.payloadHash,
        remaining: record.remaining,
        expiresAt: record.expiresAt,
        allowedRoutes: [...record.allowedRoutes],
      });
    }
  }

  function persist() {
    if (!filePath) return;
    const body = JSON.stringify({
      v: 1,
      credits: Object.fromEntries([...records].map(([id, record]) => [id, {
        payloadHash: record.payloadHash,
        remaining: record.remaining,
        expiresAt: record.expiresAt,
        allowedRoutes: [...record.allowedRoutes],
      }])),
    });
    mkdirSync(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(temp, body);
    renameSync(temp, filePath);
  }

  function lookup(token) {
    const parsed = readToken(resolved.secret, token);
    if (!parsed) return { ok: false, reason: "invalid" };
    const record = records.get(parsed.payload.credit_id);
    if (!record || !sameHex(record.payloadHash, payloadHash(parsed.payloadJson))) return { ok: false, reason: "invalid" };
    if (record.expiresAt !== parsed.payload.expires_at) return { ok: false, reason: "invalid" };
    if (Date.parse(parsed.payload.expires_at) <= now()) return { ok: false, reason: "expired" };
    return { ok: true, parsed, record };
  }

  function view(parsed, record) {
    return {
      valid: true,
      credit_id: parsed.payload.credit_id,
      remaining: record.remaining,
      allowed_routes: [...record.allowedRoutes],
      expires_at: record.expiresAt,
    };
  }

  return {
    secretSource: resolved.source,
    mint() {
      const creditId = `cp_${randomBytes(16).toString("hex")}`;
      const expiresAt = new Date(now() + ttlMs).toISOString();
      const payloadJson = canonicalPayload({ credit_id: creditId, expires_at: expiresAt });
      const token = issueToken(resolved.secret, payloadJson);
      records.set(creditId, {
        payloadHash: payloadHash(payloadJson),
        remaining: CREDIT_PACK_CALLS,
        expiresAt,
        allowedRoutes: [...CREDIT_ALLOWED_ROUTES],
      });
      persist();
      return {
        ok: true,
        charged: true,
        sku: CREDIT_PACK_SKU,
        credit_id: creditId,
        remaining: CREDIT_PACK_CALLS,
        allowed_routes: [...CREDIT_ALLOWED_ROUTES],
        expires_at: expiresAt,
        usage_header: CREDIT_USAGE_HEADER,
        balance_url: CREDIT_PACK_BALANCE_PATH,
        credit_token: token,
      };
    },
    inspect(token) {
      const found = lookup(token);
      if (!found.ok) return null;
      return view(found.parsed, found.record);
    },
    redeem(token, route) {
      const found = lookup(token);
      if (!found.ok) return { ok: false, reason: found.reason };
      if (!found.record.allowedRoutes.includes(route)) return { ok: false, reason: "route" };
      if (found.record.remaining < 1) return { ok: false, reason: "exhausted", remaining: 0 };
      found.record.remaining -= 1;
      persist();
      return {
        ok: true,
        credit_id: found.parsed.payload.credit_id,
        remaining: found.record.remaining,
      };
    },
  };
}
