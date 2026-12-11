import { createHash, createHmac, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { Credential } from "mppx";
import { SettleError } from "@x402/core/types";
import { MCP_CONTINUATION_OPERATION_MAX_BYTES } from "./mcp-json-rpc-limit.mjs";

const PAYMENT_HEADERS = ["payment-signature", "x-payment", "x-payment-signature"];
const settlementContext = new AsyncLocalStorage();

export const MCP_RECOVERY_TOOL = "recover_paid_result";
export const MCP_RECOVERY_META = "samedaydesk/recovery";

// The useful payload has its own lineage; payment/delivery signatures are not
// a usefulness verdict and may acquire transport metadata after this boundary.
export function mcpRecoveryResultDigest(result) {
  return createHash("sha256").update(JSON.stringify({
    content: result?.content,
    structuredContent: result?.structuredContent ?? null,
    isError: result?.isError === true,
  })).digest("hex");
}

// Observe the existing facilitator call, without replacing either payment rail.
// The possible-spend marker is durable BEFORE the external mutation begins.
export function trackReplaySettlementAttempts(client) {
  return new Proxy(client, {
    get(target, key) {
      if (key === "settle") return async (...args) => {
        const execution = settlementContext.getStore();
        await execution?.();
        try {
          const result = await target.settle(...args);
          await execution?.settlementReply?.(result?.success === true ? "success" : "non_success", result).catch(() => {});
          return result;
        } catch (error) {
          await execution?.settlementReply?.(error instanceof SettleError ? "non_success" : "unavailable", error).catch(() => {});
          throw error;
        }
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// The installed Express SDK supplies its buffered body at this supported hook,
// before it can discard it on settlement failure. Never turn that preparation
// into payment proof or recover a failed SDK settlement as success.
export function registerReplayHttpLifecycle(resourceServer) {
  resourceServer.onBeforeVerify(async () => {
    await settlementContext.getStore()?.httpStage?.("verification_started").catch(() => {});
  });
  resourceServer.onAfterVerify(async ({ result }) => {
    await settlementContext.getStore()?.httpStage?.(result.isValid ? "verification_accepted" : "verification_refused").catch(() => {});
  });
  resourceServer.onBeforeSettle(async ({ transportContext }) => {
    const execution = settlementContext.getStore();
    if (!execution?.prepareHttp) return;
    try { await execution.prepareHttp(transportContext); }
    catch {
      // SDK hook exceptions are observational; its explicit abort result is the
      // supported fail-closed control. The dispatch marker checks this too.
      return { abort: true, reason: "prepared_result_retention_unavailable" };
    }
  });
}

export function replaySettlementWasAttempted() {
  return settlementContext.getStore()?.attempted === true;
}

function persistentReplaySecret(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, "idempotency-replay.key");
  try { writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const key = readFileSync(file, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("invalid persisted replay key");
  return key;
}
const PAYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const EVM_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const SAFE_REPLAY_HEADERS = new Set([
  "content-type",
  "payment-response",
  "payment-receipt",
  "x-payment-response",
  "x-payment-receipt",
]);

export const DEFAULT_PAID_ROUTES = new Set([
  "/extract",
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
  "/commerce/settlement-proof",
  "/chain/transaction-receipt",
  "/chain/solana-transaction-receipt",
  "/security/wallet-policy-conformance",
  "/security/stateful-wallet-policy-conformance",
  "/conformance/sep2127-audit",
  "/conformance/x402-budget-audit",
]);

function headerValue(headers, name) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value.join(",") : String(value || "");
}

function x402PaymentHeader(headers) {
  return PAYMENT_HEADERS.map((name) => headerValue(headers, name)).find(Boolean) || "";
}

function mppPaymentHeader(headers) {
  return Credential.extractPaymentScheme(headerValue(headers, "authorization")) || "";
}

function normalizeAddress(value) {
  const candidate = String(value || "");
  return EVM_ADDRESS_PATTERN.test(candidate) ? candidate.toLowerCase() : null;
}

export function canonicalReplayUrl(value) {
  const url = new URL(value);
  url.hash = "";
  const entries = [...url.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) =>
    leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
  url.search = "";
  for (const [key, entryValue] of entries) url.searchParams.append(key, entryValue);
  return url.toString();
}

export function decodeReplayPayment(headers) {
  const encoded = x402PaymentHeader(headers);
  if (encoded) {
    try {
      const payment = JSON.parse(Buffer.from(encoded.trim(), "base64").toString("utf8"));
      const suppliedId = payment?.extensions?.["payment-identifier"]?.info?.id;
      const id = suppliedId == null ? createHash("sha256").update(encoded.trim()).digest("hex") : suppliedId;
      const payer = normalizeAddress(payment?.payload?.authorization?.from || payment?.payload?.from);
      const accepted = payment?.accepted;
      if (!PAYMENT_ID_PATTERN.test(String(id || "")) || !payer || payment?.x402Version !== 2) return null;
      if (!accepted || typeof accepted !== "object") return null;
      const terms = {
        scheme: String(accepted.scheme || ""),
        network: String(accepted.network || ""),
        asset: normalizeAddress(accepted.asset),
        amount: String(accepted.amount || ""),
        payTo: normalizeAddress(accepted.payTo),
      };
      if (terms.scheme !== "exact" || !terms.network || !terms.asset || !/^\d+$/.test(terms.amount) || !terms.payTo) {
        return null;
      }
      return {
        id: String(id),
        hasPaymentIdentifier: suppliedId != null,
        payer,
        protocol: "x402",
        credentialBinding: createHash("sha256").update(encoded.trim()).digest("hex"),
        validUntilMs: Number(payment?.payload?.authorization?.validBefore) * 1000,
        authorizationIdentity: /^0x[a-fA-F0-9]{64}$/.test(String(payment?.payload?.authorization?.nonce || ""))
          ? JSON.stringify([terms.network, terms.asset, payer, payment.payload.authorization.nonce.toLowerCase()]) : null,
        terms,
      };
    } catch {
      return null;
    }
  }

  const authorization = mppPaymentHeader(headers);
  if (!authorization) return null;
  try {
    const credential = Credential.deserialize(authorization);
    const request = credential?.challenge?.request;
    const details = request?.methodDetails;
    const payer = normalizeAddress(credential?.payload?.from);
    const payTo = normalizeAddress(request?.recipient);
    const asset = normalizeAddress(request?.currency);
    const amount = String(request?.amount || "");
    const chainId = Number(details?.chainId);
    if (credential?.challenge?.method !== "evm" || credential?.challenge?.intent !== "charge") return null;
    if (!payer || !payTo || !asset || !/^\d+$/.test(amount) || !Number.isSafeInteger(chainId) || chainId <= 0) {
      return null;
    }
    if (normalizeAddress(credential?.payload?.to) !== payTo || String(credential?.payload?.value || "") !== amount) {
      return null;
    }
    return {
      id: createHash("sha256").update(authorization).digest("hex"),
      payer,
      protocol: "mpp",
      credentialBinding: createHash("sha256").update(authorization).digest("hex"),
      validUntilMs: Number(credential?.payload?.validBefore) * 1000,
      terms: {
        scheme: "evm-charge",
        network: `eip155:${chainId}`,
        asset,
        amount,
        payTo,
      },
    };
  } catch {
    return null;
  }
}

function publicRequestUrl(req) {
  const forwardedProto = headerValue(req.headers, "x-forwarded-proto").split(",", 1)[0].trim();
  const protocol = forwardedProto || req.protocol || "https";
  const host = headerValue(req.headers, "x-forwarded-host").split(",", 1)[0].trim()
    || headerValue(req.headers, "host")
    || "localhost";
  return canonicalReplayUrl(`${protocol}://${host}${req.originalUrl || req.url || req.path || "/"}`);
}

function boundedInteger(value, fallback, minimum, maximum) {
  const candidate = Number(value);
  return Number.isInteger(candidate) && candidate >= minimum && candidate <= maximum ? candidate : fallback;
}

async function readStore(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    if (parsed?.v !== 1 || !Array.isArray(parsed.records)) throw new Error("invalid replay store");
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return { v: 1, records: [] };
    throw error;
  }
}

export function createIdempotencyReplay({
  dataDir = process.env.COMMERCE_DATA_DIR || path.join(process.cwd(), "data"),
  secret = process.env.COMMERCE_ACTOR_SECRET,
  ttlMs = boundedInteger(process.env.IDEMPOTENCY_TTL_MS, 15 * 60_000, 60_000, 24 * 60 * 60_000),
  maxEntries = boundedInteger(process.env.IDEMPOTENCY_MAX_ENTRIES, 256, 1, 2_000),
  maxResponseBytes = boundedInteger(process.env.IDEMPOTENCY_MAX_RESPONSE_BYTES, 512 * 1024, 1_024, 2 * 1024 * 1024),
  maxUnpersistedEntries = maxEntries,
  maxUnpersistedBytes = maxResponseBytes * Math.min(maxEntries, 8),
  routes = DEFAULT_PAID_ROUTES,
  inFlightPaths = routes,
  requiredReplayPaths = new Set(),
  publicUrl,
  inFlightWaitMs = boundedInteger(process.env.IDEMPOTENCY_INFLIGHT_WAIT_MS, 15_000, 50, 60_000),
  now = () => Date.now(),
} = {}) {
  const storePath = path.join(dataDir, "idempotency-replay.json");
  const tempPath = path.join(dataDir, "idempotency-replay.tmp.json");
  let queue = Promise.resolve();
  const unpersistedMcpResults = new Map();
  const doomedMcpResults = new Map();
  if (!Number.isInteger(maxUnpersistedEntries) || maxUnpersistedEntries < 1 || maxUnpersistedEntries > maxEntries) {
    throw new Error("invalid unpersisted entry cap");
  }
  if (!Number.isInteger(maxUnpersistedBytes) || maxUnpersistedBytes < maxResponseBytes || maxUnpersistedBytes > maxResponseBytes * maxEntries) {
    throw new Error("invalid unpersisted byte cap");
  }
  const replaySecret = secret || persistentReplaySecret(dataDir);
  const keyEpoch = createHmac("sha256", replaySecret).update("samedaydesk.replay-key-epoch.v1").digest("hex");

  const digest = (label, value) => createHmac("sha256", replaySecret).update(`${label}:${value}`).digest("hex");

  function bindingFor({ method, url, headers, bodyBytes }) {
    const payment = decodeReplayPayment(headers);
    if (!payment) return null;
    const requestUrl = new URL(url);
    if (publicUrl) {
      const origin = new URL(publicUrl);
      requestUrl.protocol = origin.protocol;
      requestUrl.host = origin.host;
      requestUrl.port = origin.port;
    }
    const canonicalUrl = canonicalReplayUrl(requestUrl.href);
    const normalizedMethod = String(method || "GET").toUpperCase();
    const hasRequestBody = !["GET", "HEAD"].includes(normalizedMethod);
    const requestBody = Buffer.isBuffer(bodyBytes)
      ? bodyBytes
      : Buffer.from(bodyBytes == null ? "" : String(bodyBytes));
    const material = JSON.stringify({
      v: 2,
      method: normalizedMethod,
      url: canonicalUrl,
      bodySha256: hasRequestBody ? createHash("sha256").update(requestBody).digest("hex") : null,
      payer: payment.payer,
      credentialBinding: payment.credentialBinding,
      ...payment.terms,
    });
    return {
      key: digest("payment-id", payment.id),
      credentialKey: payment.authorizationIdentity ? digest("authorization", payment.authorizationIdentity) : null,
      fingerprint: digest("request", material),
      paymentId: payment.id,
      payer: payment.payer,
      validUntilMs: payment.validUntilMs,
      protected: inFlightPaths.has(new URL(canonicalUrl).pathname),
      hasPaymentIdentifier: payment.protocol !== "x402" || payment.hasPaymentIdentifier,
    };
  }

  async function mutate(operation) {
    let result;
    queue = queue.catch(() => {}).then(async () => {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await chmod(dataDir, 0o700).catch(() => {});
      const currentTime = now();
      const persisted = await readStore(storePath);
      const records = persisted.records.filter((record) => Number(record.expiresAt) > currentTime);
      // An unknown generation is not an empty replay namespace. This also
      // quarantines active pre-epoch stores: neither rotation nor deployment
      // can reopen possible spend. Existing expiry is the automatic recovery.
      if (records.length && persisted.keyEpoch !== keyEpoch) {
        throw new Error("replay_key_generation_unavailable");
      }
      const mutation = await operation(records, currentTime);
      result = mutation.result;
      const protectedRecords = mutation.records.filter((record) => record.protected);
      if (protectedRecords.length > maxEntries) throw new Error("replay capacity exhausted");
      const bounded = [...protectedRecords, ...mutation.records.filter((record) => !record.protected)
        .sort((left, right) => Number(right.createdAt) - Number(left.createdAt))
        .slice(0, maxEntries - protectedRecords.length)];
      const temporary = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
      try {
        await temporary.writeFile(`${JSON.stringify({ v: 1, keyEpoch, records: bounded })}\n`, "utf8");
        await temporary.chmod(0o600);
        await temporary.sync();
      } finally { await temporary.close(); }
      await rename(tempPath, storePath);
      const directory = await open(dataDir, constants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
      await chmod(storePath, 0o600).catch(() => {});
    });
    await queue;
    return result;
  }

  async function lookup(binding) {
    if (!binding) return { kind: "miss" };
    return mutate(async (records) => {
      const existing = records.find((record) => record.key === binding.key || (binding.credentialKey && record.credentialKey === binding.credentialKey));
      if (!existing) return { records, result: { kind: "miss" } };
      if (existing.fingerprint !== binding.fingerprint) {
        return { records, result: { kind: "conflict" } };
      }
      // Internal recovery readback only. HTTP/MCP consumers still return their
      // unknown-outcome refusal; prepared bytes are never a replay hit.
      if (existing.pending) return { records, result: { kind: "pending", record: existing } };
      return { records, result: { kind: "hit", record: existing } };
    });
  }

  async function claim(binding) {
    if (!binding) return { kind: "miss" };
    return mutate(async (records, currentTime) => {
      const existing = records.find((record) => record.key === binding.key || (binding.credentialKey && record.credentialKey === binding.credentialKey));
      if (!existing) {
        if (Number.isFinite(binding.validUntilMs) && binding.validUntilMs <= currentTime) return { records, result: { kind: "expired" } };
        if (records.filter((record) => record.protected).length >= maxEntries) return { records, result: { kind: "capacity" } };
        const record = {
          v: 1,
          key: binding.key,
          credentialKey: binding.credentialKey,
          fingerprint: binding.fingerprint,
          pending: true,
          protected: true,
          createdAt: currentTime,
          expiresAt: Math.max(currentTime + ttlMs, Number.isFinite(binding.validUntilMs) ? binding.validUntilMs + 60_000 : 0),
        };
        return { records: [record, ...records], result: { kind: "miss", reserved: true } };
      }
      if (existing.fingerprint !== binding.fingerprint) {
        return { records, result: { kind: "conflict" } };
      }
      if (existing.pending) return { records, result: { kind: "pending" } };
      return { records, result: { kind: "hit", record: existing } };
    });
  }

  async function release(binding) {
    if (!binding) return false;
    return mutate(async (records) => ({
      records: records.filter((record) => !(
        record.key === binding.key
        && record.pending
        && record.fingerprint === binding.fingerprint
      )),
      result: true,
    }));
  }

  async function store(binding, { status, headers, body }) {
    if (!binding || status < 200 || status >= 300) return false;
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || "");
    if (!payload.length || payload.length > maxResponseBytes) return false;
    const safeHeaders = {};
    for (const [name, value] of Object.entries(headers || {})) {
      const normalized = name.toLowerCase();
      if (SAFE_REPLAY_HEADERS.has(normalized) && value != null) safeHeaders[normalized] = String(value);
    }
    if (!safeHeaders["payment-response"] && !safeHeaders["payment-receipt"] && !safeHeaders["x-payment-response"]) {
      return false;
    }
    return persistResponse(binding, { status, headers: safeHeaders, payload });
  }

  // One existing store/queue for HTTP and native MCP. The native port can also
  // retain an unpaid terminal refusal, without inventing a settlement proof.
  async function persistResponse(binding, { status, headers, payload, kind = "http" }) {
    const createdAt = now();
    const record = {
      v: 1,
      key: binding.key,
      credentialKey: binding.credentialKey,
      fingerprint: binding.fingerprint,
      protected: binding.protected === true,
      createdAt,
      expiresAt: Math.max(createdAt + ttlMs, Number.isFinite(binding.validUntilMs) ? binding.validUntilMs + 60_000 : 0),
      status,
      kind,
      headers,
      bodyBase64: payload.toString("base64"),
      bodySha256: createHash("sha256").update(payload).digest("hex"),
    };
    return mutate(async (records) => {
      const previous = records.find(entry => entry.key === record.key && entry.fingerprint === record.fingerprint);
      if (previous?.httpLifecycle) record.httpLifecycle = { ...previous.httpLifecycle, stage: "response_retained", at: now() };
      return { records: [record, ...records.filter((entry) => entry.key !== record.key)], result: true };
    });
  }

  function mcpScope(scope) {
    const endpoint = new URL(scope?.endpointUrl);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || endpoint.pathname !== "/mcp"
      || !(endpoint.protocol === "https:" || endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname))) {
      throw new Error("invalid_mcp_recovery_endpoint");
    }
    if (typeof scope?.tenantId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(scope.tenantId)) {
      throw new Error("invalid_mcp_recovery_tenant");
    }
    return { endpointUrl: endpoint.href, tenantId: scope.tenantId };
  }

  function mcpBinding({ name, arguments: args = {}, payment, scope, context = null }) {
    const endpoint = mcpScope(scope);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(name || "")) return null;
    // Ordinary SDK payments omit resource. The invoked tool name is the binding.
    // A supplied resource must name this tool and cannot be redirected.
    if (Object.hasOwn(payment || {}, "resource") && payment.resource?.url !== `mcp://tool/${name}`) return null;
    if (!payment || typeof payment !== "object" || Array.isArray(payment)) return null;
    if (context !== null && (!context || ["operationId", "reservationId", "principalId", "grantId"].some(key =>
      typeof context[key] !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(context[key]))
      || Object.keys(context).length !== 4)) return null;
    const bodyBytes = JSON.stringify({ name, arguments: args, ...endpoint, context });
    if (Buffer.byteLength(bodyBytes) > MCP_CONTINUATION_OPERATION_MAX_BYTES) return null;
    const binding = bindingFor({ method: "POST", url: endpoint.endpointUrl,
      headers: { "payment-signature": Buffer.from(JSON.stringify(payment)).toString("base64") }, bodyBytes });
    const paymentBinding = decodeReplayPayment({ "payment-signature": Buffer.from(JSON.stringify(payment)).toString("base64") });
    return binding ? { ...binding, protected: true, scope: endpoint, name,
      // One reservation cannot acquire a replacement nonce/credential. The
      // signed payer is authoritative here; app principal labels remain claims.
      key: context ? digest("mcp-reservation", JSON.stringify([endpoint, paymentBinding.payer, context.reservationId])) : binding.key,
      contextDigest: createHash("sha256").update(JSON.stringify(context)).digest("hex"),
      inputDigest: createHash("sha256").update(JSON.stringify(args)).digest("hex"),
      termsDigest: createHash("sha256").update(JSON.stringify(payment.accepted)).digest("hex"),
      paymentDigest: createHash("sha256").update(JSON.stringify(payment)).digest("hex"),
    } : null;
  }

  function mcpFailure(error, charged = null) {
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error, charged,
      newSettlementAttempt: false, usefulness: "unknown" }) }] };
  }

  function mcpRecovered(binding, result, { persisted = true, replayed = true, retention = null } = {}) {
    return { ...result, _meta: { ...result._meta, [MCP_RECOVERY_META]: {
      version: 1, ...binding.scope, operationRef: binding.key,
      name: binding.name, inputDigest: binding.inputDigest, termsDigest: binding.termsDigest,
      paymentDigest: binding.paymentDigest, contextDigest: binding.contextDigest,
      resultDigest: mcpRecoveryResultDigest(result), persisted,
      retention: retention || (persisted ? "stored" : "retryable"),
      replayed,
      newSettlementAttempt: !replayed && result?._meta?.["x402/payment-response"]?.success === true,
      usefulness: "unknown",
    } } };
  }

  function memoryExpiry(binding) {
    const currentTime = now();
    return Math.max(currentTime + ttlMs, Number.isFinite(binding.validUntilMs) ? binding.validUntilMs + 60_000 : 0);
  }

  function unpersistedByteTotal() {
    let total = 0;
    for (const entry of unpersistedMcpResults.values()) total += entry.bytes;
    return total;
  }

  function rememberDoomed(binding, reason, byteLength) {
    doomedMcpResults.delete(binding.key);
    doomedMcpResults.set(binding.key, { binding, reason, bytes: byteLength });
    while (doomedMcpResults.size > maxEntries) doomedMcpResults.delete(doomedMcpResults.keys().next().value);
  }

  async function persistUnrecoverable(binding, reason, byteLength) {
    const createdAt = now();
    const record = {
      v: 1,
      key: binding.key,
      credentialKey: binding.credentialKey,
      fingerprint: binding.fingerprint,
      protected: true,
      createdAt,
      expiresAt: memoryExpiry(binding),
      status: 200,
      kind: "mcp",
      headers: {},
      unrecoverable: reason,
      bodyBytes: byteLength,
    };
    return mutate(async (records) => ({
      records: [record, ...records.filter((entry) => entry.key !== record.key)],
      result: true,
    }));
  }

  async function sweepDoomed() {
    for (const [key, entry] of [...doomedMcpResults]) {
      try {
        await persistUnrecoverable(entry.binding, entry.reason, entry.bytes);
        doomedMcpResults.delete(key);
      } catch { /* The original reservation still blocks a second execution. */ }
    }
  }

  async function pruneUnpersisted(protectKey = null) {
    const currentTime = now();
    for (const [key, entry] of [...unpersistedMcpResults]) {
      if (entry.expiresAt > currentTime) continue;
      unpersistedMcpResults.delete(key);
      rememberDoomed(entry.binding, "mcp_result_retention_expired", entry.bytes);
    }
    const evictOldest = () => {
      const oldest = [...unpersistedMcpResults.keys()].find((key) => key !== protectKey);
      if (!oldest) return false;
      const entry = unpersistedMcpResults.get(oldest);
      unpersistedMcpResults.delete(oldest);
      rememberDoomed(entry.binding, "mcp_result_retention_evicted", entry.bytes);
      return true;
    };
    while (unpersistedMcpResults.size > maxUnpersistedEntries) {
      if (!evictOldest()) break;
    }
    while (unpersistedByteTotal() > maxUnpersistedBytes) {
      if (!evictOldest()) break;
    }
    if (protectKey && unpersistedMcpResults.has(protectKey)
      && (unpersistedMcpResults.size > maxUnpersistedEntries || unpersistedByteTotal() > maxUnpersistedBytes)) {
      const entry = unpersistedMcpResults.get(protectKey);
      unpersistedMcpResults.delete(protectKey);
      rememberDoomed(entry.binding, "mcp_result_retention_evicted", entry.bytes);
    }
    await sweepDoomed();
  }

  async function markUnrecoverable(binding, reason, byteLength) {
    try {
      await persistUnrecoverable(binding, reason, byteLength);
      doomedMcpResults.delete(binding.key);
    } catch {
      rememberDoomed(binding, reason, byteLength);
    }
  }

  function decodeMcpRecord(binding, record) {
    if (record.kind !== "mcp") return mcpFailure("recovery_record_kind_rejected");
    if (typeof record.unrecoverable === "string") return mcpFailure(record.unrecoverable, null);
    const bytes = Buffer.from(record.bodyBase64 || "", "base64");
    if (!bytes.length || bytes.length > maxResponseBytes
      || createHash("sha256").update(bytes).digest("hex") !== record.bodySha256) return mcpFailure("recovery_record_integrity");
    try {
      const result = JSON.parse(bytes.toString("utf8"));
      if (!Array.isArray(result?.content)) return mcpFailure("recovery_record_integrity");
      return mcpRecovered(binding, result);
    } catch { return mcpFailure("recovery_record_integrity"); }
  }

  async function retainMcpResult(binding, result) {
    const payload = Buffer.from(JSON.stringify(result));
    // Size is decided before any ephemeral retention. A permanently oversized
    // completed result is not kept, and it is not executed again to repair storage.
    if (payload.length > maxResponseBytes) {
      await markUnrecoverable(binding, "mcp_result_exceeds_replay_bounds", payload.length);
      return mcpRecovered(binding, result, { persisted: false, replayed: false, retention: "unrecoverable" });
    }
    doomedMcpResults.delete(binding.key);
    unpersistedMcpResults.delete(binding.key);
    unpersistedMcpResults.set(binding.key, {
      binding, result, bytes: payload.length, expiresAt: memoryExpiry(binding),
    });
    await pruneUnpersisted(binding.key);
    if (!unpersistedMcpResults.has(binding.key)) {
      return mcpRecovered(binding, result, { persisted: false, replayed: false, retention: "unrecoverable" });
    }
    try {
      await persistResponse(binding, { status: 200, headers: {}, payload, kind: "mcp" });
      unpersistedMcpResults.delete(binding.key);
      return mcpRecovered(binding, result, { replayed: false, retention: "stored" });
    } catch {
      // Bounded retryable failure only. Flush or a later read can save it.
      return mcpRecovered(binding, result, { persisted: false, replayed: false, retention: "retryable" });
    }
  }

  function doomedFailure(binding) {
    const doomed = doomedMcpResults.get(binding.key);
    if (!doomed) return null;
    if (doomed.binding.fingerprint !== binding.fingerprint) return mcpFailure("payment_identifier_request_conflict", false);
    return mcpFailure(doomed.reason, null);
  }

  async function recoverMcpResult(input) {
    let binding;
    try { binding = mcpBinding(input); } catch { return mcpFailure("recovery_scope_rejected", false); }
    if (!binding) return mcpFailure("recovery_binding_rejected", false);
    await pruneUnpersisted();
    const refused = doomedFailure(binding);
    if (refused) return refused;
    const retained = unpersistedMcpResults.get(binding.key);
    if (retained && retained.binding.fingerprint !== binding.fingerprint) return mcpFailure("payment_identifier_request_conflict", false);
    if (retained) {
      const saved = await retainMcpResult(binding, retained.result);
      if (saved._meta?.[MCP_RECOVERY_META]) {
        saved._meta[MCP_RECOVERY_META].replayed = true;
        saved._meta[MCP_RECOVERY_META].newSettlementAttempt = false;
      }
      return saved;
    }
    try {
      // Lookup only: a missing, expired or unresolved operation is never claimed
      // or executed by recovery, even if a caller still holds a valid credential.
      const cached = await lookup(binding);
      if (cached.kind === "hit") return decodeMcpRecord(binding, cached.record);
      if (cached.kind === "conflict") return mcpFailure("payment_identifier_request_conflict", false);
      return mcpFailure(cached.kind === "pending" ? "payment_execution_in_flight_or_unknown" : "recovery_not_found_or_expired");
    } catch { return mcpFailure("recovery_storage_unavailable"); }
  }

  async function runMcpTool(input, execute) {
    // Unpaid discovery remains the official wrapper's responsibility. A supplied
    // malformed paid binding is refused before an effect rather than bypassing it.
    if (!input.payment) return execute();
    let binding;
    try { binding = mcpBinding(input); } catch { return mcpFailure("recovery_scope_rejected", false); }
    if (!binding) return mcpFailure("recovery_binding_rejected", false);
    if (!Number.isFinite(binding.validUntilMs) || binding.validUntilMs > now() + ttlMs) {
      return mcpFailure("bounded_payment_validity_required", false);
    }
    let cached;
    try { cached = await claim(binding); } catch {
      // The durable state may contain earlier possible spend, including a
      // retired key generation. Refusal is not evidence of no prior charge.
      return mcpFailure("recovery_storage_unavailable", null);
    }
    if (cached.kind === "hit") return decodeMcpRecord(binding, cached.record);
    if (cached.kind === "conflict") return mcpFailure("payment_identifier_request_conflict", false);
    if (cached.kind === "pending") return recoverMcpResult(input);
    if (cached.kind === "expired" || cached.kind === "capacity") return mcpFailure(`payment_replay_${cached.kind}`, false);
    let attempted = false;
    const markAttempt = async () => {
      if (attempted) return;
      await mutate(async records => ({ records: records.map(record => record.key === binding.key
        && record.fingerprint === binding.fingerprint ? { ...record, settlementAttempted: true } : record), result: true }));
      attempted = true;
      markAttempt.attempted = true;
    };
    let result;
    try { result = await settlementContext.run(markAttempt, execute); }
    catch {
      if (!attempted) await release(binding).catch(() => {});
      return mcpFailure("paid_mcp_outcome_unresolved", attempted ? null : false);
    }
    const proof = result?._meta?.["x402/payment-response"];
    const challenge = result?.structuredContent?.x402Version === 2 && Array.isArray(result.structuredContent.accepts);
    if (proof?.success === true || !attempted && !challenge && result?.isError === true) {
      return retainMcpResult(binding, result);
    }
    if (!attempted) await release(binding).catch(() => {});
    // A failed settlement response or cancellation acknowledgement cannot release
    // possible spend. The pending journal entry stays quarantined across restart.
    return result;
  }

  async function storageStatus() {
    return mutate(async (records) => ({
      records,
      result: {
        ready: true,
        activeEntries: records.length,
        ttlSeconds: Math.floor(ttlMs / 1_000),
        maxEntries,
        maxResponseBytes,
        privacy: "HMAC-bound payment IDs and request fingerprints; response bodies expire and storage is mode 0600",
      },
    })).catch(error => ({
      ready: false,
      reason: error.message === "replay_key_generation_unavailable" ? error.message : "replay_storage_unavailable",
      activeEntries: null,
      ttlSeconds: Math.floor(ttlMs / 1_000),
      maxEntries,
      maxResponseBytes,
    }));
  }

  const publicProfile = Object.freeze({
    ttlSeconds: Math.floor(ttlMs / 1_000),
    mismatchStatus: 409,
    requestBinding: Object.freeze([
      "method",
      "canonical_url",
      "exact_raw_body_sha256",
      "payer",
      "payment_terms",
      "exact_settled_credential",
    ]),
  });

  async function middleware(req, res, next) {
    if (!routes.has(req.path)) return next();
    const binding = bindingFor({
      method: req.method,
      url: publicRequestUrl(req),
      headers: req.headers,
      bodyBytes: req.rawBody,
    });
    if (!binding) {
      if (requiredReplayPaths.has(req.path) && (x402PaymentHeader(req.headers) || mppPaymentHeader(req.headers))) {
        return res.status(400).json({ ok: false, error: "replayable_payment_credential_required", charged: false });
      }
      return next();
    }

    const useInFlight = inFlightPaths.has(req.path);
    // Batch (and any requiredReplayPaths route) needs an explicit x402 payment-identifier
    // for durable replay. MPP bindings set hasPaymentIdentifier via non-x402 protocol.
    // Keep expiry/TTL as a separate classification from a missing identifier.
    if (requiredReplayPaths.has(req.path) && !binding.hasPaymentIdentifier) {
      return res.status(400).json({ ok: false, error: "payment_identifier_required", charged: false });
    }
    if (requiredReplayPaths.has(req.path) && (!Number.isFinite(binding.validUntilMs) || binding.validUntilMs > now() + ttlMs)) {
      return res.status(400).json({ ok: false, error: "bounded_payment_validity_required", charged: false });
    }
    let cached;
    try { cached = useInFlight ? await claim(binding) : await lookup(binding); }
    catch (error) {
      if (error.message !== "replay_key_generation_unavailable") throw error;
      res.set("Cache-Control", "no-store");
      return res.status(503).json({ ok: false, error: error.message, charged: null, newSettlementAttempt: false,
        boundary: "Retained replay reservations use an unavailable key generation. Preserve and reconcile the original state or wait for its existing expiry; do not create a replacement payment automatically." });
    }
    if (cached.kind === "expired" || cached.kind === "capacity") {
      return res.status(cached.kind === "expired" ? 409 : 503).json({ ok: false, error: `payment_replay_${cached.kind}`, charged: false });
    }
    if (cached.kind === "pending") {
      const deadline = Date.now() + inFlightWaitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        cached = await lookup(binding);
        if (cached.kind !== "pending") break;
      }
      if (cached.kind === "pending" || cached.kind === "miss") {
        res.set("Cache-Control", "no-store");
        res.set("X-Payment-Idempotency", "in_flight");
        return res.status(503).json({
          ok: false,
          error: "payment_execution_in_flight_or_unknown",
          charged: null,
          newSettlementAttempt: false,
          boundary: "Matching execution is active or unresolved. This request did not settle or fetch again. Reconcile the original attempt; do not create a replacement payment automatically.",
        });
      }
    }
    if (cached.kind === "conflict") {
      res.set("Cache-Control", "no-store");
      res.set("X-Payment-Idempotency", "conflict");
      return res.status(409).json({
        ok: false,
        error: "payment_identifier_request_conflict",
        charged: false,
        boundary: "The payment identifier is already bound to a different canonical request, payer, or payment term.",
      });
    }
    if (cached.kind === "hit" && !cached.record.bodyBase64) {
      res.set("Cache-Control", "no-store");
      return res.status(409).json({
        ok: false,
        error: cached.record.unrecoverable || "recovery_record_integrity",
        charged: null,
        newSettlementAttempt: false,
        usefulness: "unknown",
      });
    }
    if (cached.kind === "hit") {
      for (const [name, value] of Object.entries(cached.record.headers || {})) res.set(name, value);
      res.set("Cache-Control", "no-store");
      res.set("X-Payment-Replay", "hit");
      res.set("X-Payment-Idempotency", "replay");
      return res.status(cached.record.status).send(Buffer.from(cached.record.bodyBase64, "base64"));
    }

    const chunks = [];
    let settlementAttempted = false;
    let preparationRetained = false;
    const needsPreparation = cached.reserved && decodeReplayPayment(req.headers)?.protocol === "x402";
    const updateHttp = async (patch, prepared, required = false) => mutate(async (records) => {
      const record = records.find(entry => entry.key === binding.key && entry.fingerprint === binding.fingerprint);
      if (!record || required && !record.pending) {
        if (required) throw new Error("prepared_replay_reservation_unavailable");
        return { records, result: false };
      }
      return { records: records.map(entry => entry === record ? {
        ...entry,
        httpLifecycle: { v: 1, ...entry.httpLifecycle, ...patch, at: now() },
        ...(prepared ? { prepared } : {}),
      } : entry), result: true };
    });
    const markSettlementAttempt = async () => {
      if (!cached.reserved) return;
      if (needsPreparation && !preparationRetained) throw new Error("prepared_result_retention_unavailable");
      settlementAttempted = true;
      markSettlementAttempt.attempted = true;
      await mutate(async (records) => {
        const record = records.find(entry => entry.key === binding.key && entry.fingerprint === binding.fingerprint && entry.pending);
        if (!record) throw new Error("settlement_replay_reservation_unavailable");
        return { records: records.map(entry => entry === record ? {
          ...entry, settlementAttempted: true,
          ...(needsPreparation ? { httpLifecycle: { ...entry.httpLifecycle, stage: "settlement_attempted", settlementReply: "unknown", at: now() } } : {}),
        } : entry), result: true };
      });
    };
    if (needsPreparation) {
      markSettlementAttempt.httpStage = stage => updateHttp({ stage });
      markSettlementAttempt.prepareHttp = async context => {
        const adapter = context?.request?.adapter;
        const selected = adapter && bindingFor({ method: adapter.getMethod(), url: adapter.getUrl(), headers: req.headers, bodyBytes: req.rawBody });
        const payload = context?.responseBody;
        if (selected?.fingerprint !== binding.fingerprint || !Buffer.isBuffer(payload)
          || !payload.length || payload.length > maxResponseBytes || res.statusCode < 200 || res.statusCode >= 300) {
          throw new Error("prepared_result_not_retainable");
        }
        const contentType = context.responseHeaders?.["content-type"];
        if (contentType !== undefined && (typeof contentType !== "string" || contentType.length > 256 || /[\r\n\0]/.test(contentType))) {
          throw new Error("prepared_result_headers_invalid");
        }
        await updateHttp({ stage: "result_prepared" }, {
          v: 1, qualification: "unqualified", preparedAt: now(), status: res.statusCode,
          headers: contentType ? { "content-type": contentType } : {},
          byteLength: payload.length, bodyBase64: payload.toString("base64"),
          bodySha256: createHash("sha256").update(payload).digest("hex"),
        }, true);
        preparationRetained = true;
      };
      markSettlementAttempt.settlementReply = (settlementReply, reply) => updateHttp({
        stage: "settlement_reply_observed", settlementReply,
        // A reported reference is correlation evidence, never independent chain
        // verification, an SDK receipt, or permission to promote preparation.
        ...(/^0x[a-fA-F0-9]{64}$/.test(reply?.transaction || "") ? { reportedTransaction: reply.transaction } : {}),
        ...(reply instanceof SettleError ? { replyHttpStatus: reply.statusCode } : {}),
      });
      res.once?.("finish", () => { void updateHttp({ transport: "finished" }).catch(() => {}); });
      res.once?.("close", () => { if (!res.writableFinished) void updateHttp({ transport: "closed_before_finish" }).catch(() => {}); });
    }
    let capturedBytes = 0;
    let overflow = false;
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    const capture = (chunk, encoding) => {
      if (chunk == null || overflow) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined);
      capturedBytes += buffer.length;
      if (capturedBytes > maxResponseBytes) {
        overflow = true;
        chunks.length = 0;
      } else {
        chunks.push(buffer);
      }
    };
    res.write = function(chunk, encoding, callback) {
      capture(chunk, encoding);
      return originalWrite(chunk, encoding, callback);
    };
    let endScheduled = false;
    res.end = function(chunk, encoding, callback) {
      capture(chunk, encoding);
      const responseHeaders = res.getHeaders?.() || {};
      const hasSettlementProof = Boolean(
        responseHeaders["payment-response"]
        || responseHeaders["payment-receipt"]
        || responseHeaders["x-payment-response"],
      );
      if (endScheduled || overflow || res.statusCode < 200 || res.statusCode >= 300 || !hasSettlementProof) {
        const finish = () => originalEnd(chunk, encoding, callback);
        if (cached.reserved && !settlementAttempted && !hasSettlementProof) {
          endScheduled = true;
          void release(binding).catch(() => {}).finally(finish);
          return res;
        }
        return finish();
      }
      endScheduled = true;
      void store(binding, {
        status: res.statusCode,
        headers: responseHeaders,
        body: Buffer.concat(chunks),
      })
        .catch((error) => console.error(`idempotency replay write failed: ${error.message}`))
        .finally(() => originalEnd(chunk, encoding, callback));
      return res;
    };
    return settlementContext.run(markSettlementAttempt, () => next());
  }

  return {
    middleware,
    bindingFor,
    lookup,
    claim,
    release,
    store,
    runMcpTool,
    recoverMcpResult,
    mcpRecoveryProfile: scope => ({ version: 1, tool: MCP_RECOVERY_TOOL, ...mcpScope(scope) }),
    async flushMcpResults() {
      await pruneUnpersisted();
      for (const { binding, result } of [...unpersistedMcpResults.values()]) await retainMcpResult(binding, result);
      return { pendingPersistence: unpersistedMcpResults.size };
    },
    storageStatus,
    publicProfile,
    flush: () => queue,
    storePath,
  };
}
