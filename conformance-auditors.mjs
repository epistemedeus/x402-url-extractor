import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, isIPv4 } from "node:net";
import { z } from "zod";

export const SEP2127_AUDIT_ROUTE = "/conformance/sep2127-audit";
export const X402_BUDGET_AUDIT_ROUTE = "/conformance/x402-budget-audit";
export const SEP2127_AUDIT_PRODUCT = "samedaydesk-sep2127-audit";
export const X402_BUDGET_AUDIT_PRODUCT = "samedaydesk-x402-budget-audit";
export const CONFORMANCE_AUDIT_VERSION = "1.0.0";
export const ERC8004_REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";

const PAYMENT_REQUIRED_PASS_MAX = 6500;
const PAYMENT_REQUIRED_HARD_MAX = 8192;
const HEADER_BLOCK_MAX = 8192;
const BODY_CAP = 256 * 1024;
const TIMEOUT_MS = 5000;
const USER_AGENT = "SameDayDesk-Conformance-Audit/1.0";
const SECRET_QUERY = /^(?:access_token|api[_-]?key|auth|authorization|key|password|secret|signature|token)$/i;

const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 4],
]) blockedV4.addSubnet(address, prefix, "ipv4");
blockedV4.addAddress("255.255.255.255", "ipv4");

const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["2002::", 16],
  ["2001::", 32],
  ["64:ff9b:1::", 48],
  ["ff00::", 8],
]) blockedV6.addSubnet(address, prefix, "ipv6");

const FIX_TEXT = Object.freeze({
  transport_failed: "Make the HTTPS origin complete a TLS response within 5 seconds. Do not redirect.",
  ssrf_blocked: "Publish the service on a public HTTPS address. Private, loopback, link-local, and tunnel addresses are not audited.",
  redirect_rejected: "Serve the discovery document directly. Do not answer with a 3xx redirect.",
  body_too_large: "Keep each discovery document at or below 256 KiB.",
  body_json: "Return a JSON object body.",
  card_status: "Serve GET /mcp/server-card with HTTP 200.",
  card_media: "Set Content-Type on /mcp/server-card to application/mcp-server-card+json; charset=utf-8.",
  card_charset: "Add charset=utf-8 to the /mcp/server-card Content-Type.",
  card_spec_version: "Remove specVersion from the MCP server card.",
  card_etag: "Send a strong quoted SHA-256 ETag of the exact /mcp/server-card bytes.",
  card_head: "Answer HEAD /mcp/server-card with 200 and the same ETag as GET.",
  card_options: "Answer OPTIONS /mcp/server-card with 204.",
  card_not_modified: "Answer If-None-Match of the card ETag with 304.",
  card_alias_status: "Serve GET /.well-known/mcp/server-card.json with HTTP 200.",
  card_alias_media: "Set the legacy server card Content-Type to application/mcp-server-card+json; charset=utf-8.",
  card_alias_bytes: "Return the same bytes from /mcp/server-card and /.well-known/mcp/server-card.json.",
  card_alias_charset: "Add charset=utf-8 to the legacy server card Content-Type.",
  card_alias_etag: "Send a strong quoted SHA-256 ETag of the exact legacy server card bytes.",
  card_alias_head: "Answer HEAD on the legacy server card with 200 and the same ETag as GET.",
  card_alias_options: "Answer OPTIONS on the legacy server card with 204.",
  card_alias_not_modified: "Answer If-None-Match of the legacy card ETag with 304.",
  catalog_status: "Serve GET /.well-known/ai-catalog.json with HTTP 200.",
  catalog_media: "Set the AI catalog Content-Type to application/ai-catalog+json; charset=utf-8.",
  catalog_charset: "Add charset=utf-8 to the AI catalog Content-Type.",
  catalog_spec_version: "Set the AI catalog specVersion to 0.9.",
  catalog_display_name: "Set host.displayName on the AI catalog to a non-empty string.",
  catalog_entries: "Publish AI catalog entries with identifier, type, and url, and do not embed entry data.",
  catalog_etag: "Send a strong quoted SHA-256 ETag of the exact AI catalog bytes.",
  catalog_head: "Answer HEAD /.well-known/ai-catalog.json with 200 and the same ETag as GET.",
  catalog_options: "Answer OPTIONS /.well-known/ai-catalog.json with 204.",
  catalog_not_modified: "Answer If-None-Match of the catalog ETag with 304.",
  registration_status: "Serve GET /.well-known/agent-registration.json with HTTP 200.",
  registration_media: "Set the registration Content-Type to application/json; charset=utf-8.",
  registration_charset: "Add charset=utf-8 to the registration Content-Type.",
  registration_type: "Set the registration type to https://eips.ethereum.org/EIPS/eip-8004#registration-v1.",
  registration_list: "Publish registrations as an array. Use an empty array until an on-chain agent id exists.",
  registration_etag: "Send a strong quoted SHA-256 ETag of the exact registration bytes.",
  registration_head: "Answer HEAD on the registration document with 200 and the same ETag as GET.",
  registration_options: "Answer OPTIONS on the registration document with 204.",
  registration_not_modified: "Answer If-None-Match of the registration ETag with 304.",
  mcp_tools: "Answer POST /mcp tools/list with a JSON or event-stream result.tools array.",
  mcp_readonly_hint: "Set annotations.readOnlyHint to a boolean on every MCP tool.",
  http_status: "Answer the audited URL with HTTP 402.",
  payment_required_missing: "Send the PAYMENT-REQUIRED header on the HTTP 402 response.",
  payment_required_unreadable: "Base64-encode a JSON object in the PAYMENT-REQUIRED value.",
  payment_required_bytes: "Keep the PAYMENT-REQUIRED value at or below 6500 bytes. 6501 through 8192 is a warning. Above 8192 fails.",
  header_block_bytes: "Keep the HTTP/1 status line and header block at or below 8192 bytes.",
  bazaar_missing: "Include extensions.bazaar as an object in the PAYMENT-REQUIRED JSON.",
  cors_origin: "Send Access-Control-Allow-Origin on the HTTP 402 response.",
  cors_expose: "Include payment-required in Access-Control-Expose-Headers.",
  mpp_challenge: "Send WWW-Authenticate: Payment on the HTTP 402 response.",
});

export class ConformanceAuditError extends Error {
  constructor(message, code = "invalid_url") {
    super(message);
    this.name = "ConformanceAuditError";
    this.code = code;
    this.statusCode = 400;
  }
}

export function conformanceAuditAllowsLoopback(env = process.env) {
  return env.CONFORMANCE_AUDIT_ALLOW_LOOPBACK === "1";
}

export function conformanceAuditRejectsUnauthorized(env = process.env) {
  return env.CONFORMANCE_AUDIT_TLS_INSECURE !== "1";
}

function unwrapMapped(address) {
  const raw = String(address || "").replace(/^\[|\]$/g, "");
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(raw);
  if (!hex) return raw;
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

function isLoopbackAddress(address) {
  const unwrapped = unwrapMapped(address);
  if (isIPv4(unwrapped)) return Number(unwrapped.split(".")[0]) === 127;
  const lower = address.toLowerCase();
  return lower === "::1" || lower === "0:0:0:0:0:0:0:1";
}

export function isBlockedConformanceAddress(address, { allowLoopback = false } = {}) {
  const raw = String(address || "").replace(/^\[|\]$/g, "");
  const unwrapped = unwrapMapped(raw);
  if (allowLoopback && isLoopbackAddress(unwrapped)) return false;
  if (isIPv4(unwrapped)) return blockedV4.check(unwrapped, "ipv4");
  if (isIP(raw) === 6) return blockedV6.check(raw, "ipv6");
  return true;
}

function assertHostnamePolicy(hostname, allowLoopback) {
  const host = hostname.replace(/\.$/, "").toLowerCase();
  if (host === "localhost") {
    if (!allowLoopback) throw new ConformanceAuditError("That hostname is blocked.", "ssrf_blocked");
    return;
  }
  if (host.endsWith(".localhost") || host.endsWith(".local") || host === "localhost.localdomain") {
    throw new ConformanceAuditError("That hostname is blocked.", "ssrf_blocked");
  }
}

export function normalizeConformanceTarget(value, { allowLoopback = false } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    throw new ConformanceAuditError("url must be an https URL.", "invalid_url");
  }
  if (value.includes("#") || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ConformanceAuditError("url must be an https URL.", "invalid_url");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConformanceAuditError("url must be an https URL.", "invalid_url");
  }
  if (url.protocol !== "https:") throw new ConformanceAuditError("url must use https.", "invalid_url");
  if (url.username || url.password) throw new ConformanceAuditError("url must not include credentials.", "invalid_url");
  if (!url.hostname) throw new ConformanceAuditError("url must include a host.", "invalid_url");
  for (const key of url.searchParams.keys()) {
    if (SECRET_QUERY.test(key)) throw new ConformanceAuditError("url must not carry a credential query.", "invalid_url");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) || hostname.includes(":")) {
    if (isBlockedConformanceAddress(hostname, { allowLoopback })) {
      throw new ConformanceAuditError("That URL uses a blocked address.", "ssrf_blocked");
    }
  } else {
    assertHostnamePolicy(hostname, allowLoopback);
  }
  return url;
}

function pinnedLookup(resolved) {
  return (_hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const family = resolved.family;
    if (options?.all) return callback(null, [{ address: resolved.address, family }]);
    if (options?.family && options.family !== 0 && options.family !== family) {
      const error = new Error("pinned address family mismatch");
      error.code = "EAI_AGAIN";
      return callback(error);
    }
    return callback(null, resolved.address, family);
  };
}

async function resolvePinned(url, allowLoopback) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) || hostname.includes(":")) {
    const unwrapped = unwrapMapped(hostname);
    if (isBlockedConformanceAddress(hostname, { allowLoopback })) {
      throw new ConformanceAuditError("That URL uses a blocked address.", "ssrf_blocked");
    }
    if (isIPv4(unwrapped)) return { address: unwrapped, family: 4 };
    return { address: hostname, family: 6 };
  }
  let records = [];
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new ConformanceAuditError("That hostname did not resolve.", "dns_failed");
  }
  if (!records.length) throw new ConformanceAuditError("That hostname did not resolve.", "dns_failed");
  const loopbackName = hostname.replace(/\.$/, "").toLowerCase() === "localhost";
  for (const record of records) {
    if (isBlockedConformanceAddress(record.address, { allowLoopback: allowLoopback && loopbackName })) {
      throw new ConformanceAuditError("That hostname resolves to a blocked address.", "ssrf_blocked");
    }
  }
  return { address: records[0].address, family: records[0].family };
}

function requestOnce(target, { method = "GET", headers = {}, body = null, resolved, rejectUnauthorized = true, readBody = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      protocol: "https:",
      hostname: resolved.address,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method,
      headers: {
        host: target.host,
        "user-agent": USER_AGENT,
        accept: headers.accept || "*/*",
        ...headers,
      },
      lookup: pinnedLookup(resolved),
      servername: isIP(target.hostname) ? undefined : target.hostname,
      rejectUnauthorized,
      timeout: TIMEOUT_MS,
    }, (response) => {
      const finish = (buffer, tooBig = false) => resolve({
        status: response.statusCode || 0,
        statusMessage: response.statusMessage || "",
        headers: response.headers,
        rawHeaders: response.rawHeaders || [],
        body: buffer,
        tooBig,
      });
      if (!readBody || method === "HEAD" || method === "OPTIONS") {
        response.resume();
        response.on("end", () => finish(Buffer.alloc(0)));
        response.on("error", reject);
        return;
      }
      const chunks = [];
      let size = 0;
      let tooBig = false;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > BODY_CAP) {
          tooBig = true;
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => finish(Buffer.concat(chunks), tooBig));
      response.on("error", reject);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function headerValue(headers, name) {
  const value = headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(", ");
  return value == null ? "" : String(value);
}

function rawHeader(rawHeaders, name) {
  const wanted = name.toLowerCase();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (String(rawHeaders[index]).toLowerCase() === wanted) return String(rawHeaders[index + 1] ?? "");
  }
  return "";
}

function mediaType(contentType) {
  return String(contentType || "").split(";")[0].trim().toLowerCase();
}

function hasCharsetUtf8(contentType) {
  return /(?:^|;)\s*charset\s*=\s*utf-8\s*(?:;|$)/i.test(String(contentType || ""));
}

function quotedBodyEtag(body) {
  return `"${createHash("sha256").update(body).digest("hex")}"`;
}

function isRedirect(status) {
  return status >= 300 && status < 400;
}

function addCheck(checks, id, status, code) {
  checks.push({ id, status, code: status === "pass" ? null : code });
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

export function conformanceFix(codes) {
  const unique = uniqueSorted(codes);
  if (unique.length === 0) return "No wire changes.";
  return unique.map((code) => FIX_TEXT[code] || `Fix ${code}.`).join("\n");
}

function parseJsonObject(body) {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readDocument(origin, path, resolved, options) {
  const target = new URL(path, origin);
  try {
    return await requestOnce(target, { method: "GET", resolved, rejectUnauthorized: options.rejectUnauthorized, headers: { accept: "application/json" } });
  } catch {
    return null;
  }
}

async function wireChecks(checks, prefix, response, { media, compareBytes = null } = {}) {
  if (!response) {
    addCheck(checks, `${prefix}_status`, "fail", "transport_failed");
    return null;
  }
  if (isRedirect(response.status)) {
    addCheck(checks, `${prefix}_status`, "fail", "redirect_rejected");
    return null;
  }
  if (response.tooBig) {
    addCheck(checks, `${prefix}_status`, "fail", "body_too_large");
    return null;
  }
  addCheck(checks, `${prefix}_status`, response.status === 200 ? "pass" : "fail", `${prefix}_status`);
  const type = headerValue(response.headers, "content-type");
  addCheck(checks, `${prefix}_media`, mediaType(type) === media ? "pass" : "fail", `${prefix}_media`);
  addCheck(checks, `${prefix}_charset`, hasCharsetUtf8(type) ? "pass" : "fail", `${prefix}_charset`);
  if (compareBytes) {
    addCheck(checks, `${prefix}_bytes`, response.body.equals(compareBytes) ? "pass" : "fail", `${prefix}_bytes`);
  }
  const expected = quotedBodyEtag(response.body);
  const etag = headerValue(response.headers, "etag").trim();
  addCheck(checks, `${prefix}_etag`, etag === expected ? "pass" : "fail", `${prefix}_etag`);
  return { etag: etag === expected ? etag : "", body: response.body };
}

async function methodChecks(checks, prefix, origin, path, etag, resolved, options) {
  const target = new URL(path, origin);
  let head = null;
  let optionsResponse = null;
  let cached = null;
  try {
    head = await requestOnce(target, { method: "HEAD", resolved, rejectUnauthorized: options.rejectUnauthorized, readBody: false });
  } catch {
    head = null;
  }
  try {
    optionsResponse = await requestOnce(target, { method: "OPTIONS", resolved, rejectUnauthorized: options.rejectUnauthorized, readBody: false });
  } catch {
    optionsResponse = null;
  }
  if (etag) {
    try {
      cached = await requestOnce(target, {
        method: "GET",
        resolved,
        rejectUnauthorized: options.rejectUnauthorized,
        headers: { "if-none-match": etag, accept: "application/json" },
        readBody: false,
      });
    } catch {
      cached = null;
    }
  }
  const headEtag = head ? headerValue(head.headers, "etag").trim() : "";
  addCheck(checks, `${prefix}_head`, head && head.status === 200 && headEtag === etag ? "pass" : "fail", `${prefix}_head`);
  addCheck(checks, `${prefix}_options`, optionsResponse && optionsResponse.status === 204 ? "pass" : "fail", `${prefix}_options`);
  addCheck(checks, `${prefix}_not_modified`, cached && cached.status === 304 ? "pass" : "fail", `${prefix}_not_modified`);
}

function catalogEntriesOk(body) {
  if (!Array.isArray(body?.entries) || body.entries.length === 0) return false;
  return body.entries.every((entry) => entry && typeof entry === "object"
    && typeof entry.identifier === "string" && entry.identifier.length > 0
    && typeof entry.type === "string" && entry.type.length > 0
    && typeof entry.url === "string" && entry.url.length > 0
    && !Object.hasOwn(entry, "data"));
}

function parseMcpTools(body) {
  const text = body.toString("utf8").trim();
  if (!text) return null;
  const candidates = [];
  if (text.startsWith("{")) candidates.push(text);
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) candidates.push(line.slice(5).trim());
  }
  for (const candidate of candidates.reverse()) {
    try {
      const parsed = JSON.parse(candidate);
      const tools = parsed?.result?.tools || parsed?.tools;
      if (Array.isArray(tools)) return tools;
    } catch {
      // A non-JSON event line is ignored. The next candidate may be the tools list.
    }
  }
  return null;
}

function report(product, url, checks, extra = {}) {
  const failures = uniqueSorted(checks.filter((check) => check.status === "fail").map((check) => check.code));
  const warnings = uniqueSorted(checks.filter((check) => check.status === "warn").map((check) => check.code));
  const decision = failures.length ? "fail" : warnings.length ? "warn" : "pass";
  return {
    ok: decision !== "fail",
    product,
    version: CONFORMANCE_AUDIT_VERSION,
    checkedAt: new Date().toISOString(),
    decision,
    url,
    failures,
    warnings,
    fix: conformanceFix([...failures, ...warnings]),
    checks,
    boundary: {
      credentialsUsed: false,
      targetPaymentSent: false,
      redirectsFollowed: false,
    },
    ...extra,
  };
}

function transportReport(product, url) {
  const checks = [{ id: "transport", status: "fail", code: "transport_failed" }];
  return report(product, url, checks);
}

async function auditOptions(value, options) {
  const allowLoopback = options.allowLoopback === true;
  const rejectUnauthorized = options.rejectUnauthorized !== false;
  const url = normalizeConformanceTarget(value, { allowLoopback });
  let resolved;
  try {
    resolved = await resolvePinned(url, allowLoopback);
  } catch (error) {
    const code = error instanceof ConformanceAuditError && error.code === "ssrf_blocked" ? "ssrf_blocked" : "transport_failed";
    return { url, resolved: null, rejectUnauthorized, blocked: code };
  }
  return { url, resolved, rejectUnauthorized, blocked: "" };
}

export async function auditSep2127(value, options = {}) {
  const prepared = await auditOptions(value, options);
  const origin = prepared.url.origin;
  if (prepared.blocked === "ssrf_blocked") {
    return report(SEP2127_AUDIT_PRODUCT, origin, [{ id: "target", status: "fail", code: "ssrf_blocked" }]);
  }
  if (prepared.blocked || !prepared.resolved) return transportReport(SEP2127_AUDIT_PRODUCT, origin);
  const checks = [];
  const requestOptions = { rejectUnauthorized: prepared.rejectUnauthorized };
  const card = await readDocument(origin, "/mcp/server-card", prepared.resolved, requestOptions);
  const cardWire = await wireChecks(checks, "card", card, { media: "application/mcp-server-card+json" });
  const cardJson = cardWire ? parseJsonObject(cardWire.body) : null;
  if (cardWire && !cardJson) addCheck(checks, "card_json", "fail", "body_json");
  if (cardJson) {
    addCheck(checks, "card_spec_version", Object.hasOwn(cardJson, "specVersion") ? "fail" : "pass", "card_spec_version");
  } else if (cardWire) {
    addCheck(checks, "card_spec_version", "fail", "card_spec_version");
  }
  if (cardWire?.etag) await methodChecks(checks, "card", origin, "/mcp/server-card", cardWire.etag, prepared.resolved, requestOptions);
  else {
    addCheck(checks, "card_head", "fail", "card_head");
    addCheck(checks, "card_options", "fail", "card_options");
    addCheck(checks, "card_not_modified", "fail", "card_not_modified");
  }

  const alias = await readDocument(origin, "/.well-known/mcp/server-card.json", prepared.resolved, requestOptions);
  const aliasWire = await wireChecks(checks, "card_alias", alias, {
    media: "application/mcp-server-card+json",
    ...(cardWire ? { compareBytes: cardWire.body } : {}),
  });
  if (!cardWire || !aliasWire) {
    if (!checks.some((check) => check.id === "card_alias_bytes")) addCheck(checks, "card_alias_bytes", "fail", "card_alias_bytes");
  }
  if (aliasWire?.etag) await methodChecks(checks, "card_alias", origin, "/.well-known/mcp/server-card.json", aliasWire.etag, prepared.resolved, requestOptions);
  else {
    addCheck(checks, "card_alias_head", "fail", "card_alias_head");
    addCheck(checks, "card_alias_options", "fail", "card_alias_options");
    addCheck(checks, "card_alias_not_modified", "fail", "card_alias_not_modified");
  }

  const catalog = await readDocument(origin, "/.well-known/ai-catalog.json", prepared.resolved, requestOptions);
  const catalogWire = await wireChecks(checks, "catalog", catalog, { media: "application/ai-catalog+json" });
  const catalogJson = catalogWire ? parseJsonObject(catalogWire.body) : null;
  if (catalogWire && !catalogJson) addCheck(checks, "catalog_json", "fail", "body_json");
  if (catalogJson) {
    addCheck(checks, "catalog_spec_version", catalogJson.specVersion === "0.9" ? "pass" : "fail", "catalog_spec_version");
    const displayName = catalogJson.host && typeof catalogJson.host.displayName === "string" ? catalogJson.host.displayName.trim() : "";
    addCheck(checks, "catalog_display_name", displayName ? "pass" : "fail", "catalog_display_name");
    addCheck(checks, "catalog_entries", catalogEntriesOk(catalogJson) ? "pass" : "fail", "catalog_entries");
  } else if (catalogWire) {
    addCheck(checks, "catalog_spec_version", "fail", "catalog_spec_version");
    addCheck(checks, "catalog_display_name", "fail", "catalog_display_name");
    addCheck(checks, "catalog_entries", "fail", "catalog_entries");
  }
  if (catalogWire?.etag) await methodChecks(checks, "catalog", origin, "/.well-known/ai-catalog.json", catalogWire.etag, prepared.resolved, requestOptions);
  else {
    addCheck(checks, "catalog_head", "fail", "catalog_head");
    addCheck(checks, "catalog_options", "fail", "catalog_options");
    addCheck(checks, "catalog_not_modified", "fail", "catalog_not_modified");
  }

  let tools = null;
  let mcpResponse = null;
  try {
    mcpResponse = await requestOnce(new URL("/mcp", origin), {
      method: "POST",
      resolved: prepared.resolved,
      rejectUnauthorized: prepared.rejectUnauthorized,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
  } catch {
    mcpResponse = null;
  }
  if (!mcpResponse || isRedirect(mcpResponse.status) || mcpResponse.tooBig || mcpResponse.status !== 200) {
    addCheck(checks, "mcp_tools", "fail", mcpResponse && isRedirect(mcpResponse.status) ? "redirect_rejected" : "mcp_tools");
  } else {
    tools = parseMcpTools(mcpResponse.body);
    addCheck(checks, "mcp_tools", tools ? "pass" : "fail", "mcp_tools");
  }
  if (tools) {
    const hintsOk = tools.every((tool) => typeof tool?.annotations?.readOnlyHint === "boolean");
    addCheck(checks, "mcp_readonly_hint", hintsOk ? "pass" : "fail", "mcp_readonly_hint");
  } else {
    addCheck(checks, "mcp_readonly_hint", "fail", "mcp_readonly_hint");
  }

  const registration = await readDocument(origin, "/.well-known/agent-registration.json", prepared.resolved, requestOptions);
  const registrationWire = await wireChecks(checks, "registration", registration, { media: "application/json" });
  const registrationJson = registrationWire ? parseJsonObject(registrationWire.body) : null;
  if (registrationWire && !registrationJson) addCheck(checks, "registration_json", "fail", "body_json");
  if (registrationJson) {
    addCheck(checks, "registration_type", registrationJson.type === ERC8004_REGISTRATION_TYPE ? "pass" : "fail", "registration_type");
    addCheck(checks, "registration_list", Array.isArray(registrationJson.registrations) ? "pass" : "fail", "registration_list");
  } else if (registrationWire) {
    addCheck(checks, "registration_type", "fail", "registration_type");
    addCheck(checks, "registration_list", "fail", "registration_list");
  }
  if (registrationWire?.etag) {
    await methodChecks(checks, "registration", origin, "/.well-known/agent-registration.json", registrationWire.etag, prepared.resolved, requestOptions);
  } else {
    addCheck(checks, "registration_head", "fail", "registration_head");
    addCheck(checks, "registration_options", "fail", "registration_options");
    addCheck(checks, "registration_not_modified", "fail", "registration_not_modified");
  }
  return report(SEP2127_AUDIT_PRODUCT, origin, checks);
}

function decodePaymentRequired(value) {
  if (!value) return null;
  for (const encoding of ["base64", "base64url"]) {
    try {
      const parsed = JSON.parse(Buffer.from(value, encoding).toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // The other encoding may still be a JSON object.
    }
  }
  return null;
}

function http1HeaderBlock(response) {
  const statusLine = `HTTP/1.1 ${response.status}${response.statusMessage ? ` ${response.statusMessage}` : ""}`;
  const lines = [statusLine];
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
  }
  return Buffer.byteLength(`${lines.join("\r\n")}\r\n\r\n`);
}

export async function auditX402Budget(value, options = {}) {
  const prepared = await auditOptions(value, options);
  const auditedUrl = prepared.url.href;
  if (prepared.blocked === "ssrf_blocked") {
    return report(X402_BUDGET_AUDIT_PRODUCT, auditedUrl, [{ id: "target", status: "fail", code: "ssrf_blocked" }]);
  }
  if (prepared.blocked || !prepared.resolved) return transportReport(X402_BUDGET_AUDIT_PRODUCT, auditedUrl);
  let response = null;
  try {
    response = await requestOnce(prepared.url, {
      method: "GET",
      resolved: prepared.resolved,
      rejectUnauthorized: prepared.rejectUnauthorized,
      headers: { accept: "application/json" },
      readBody: false,
    });
  } catch {
    return transportReport(X402_BUDGET_AUDIT_PRODUCT, auditedUrl);
  }
  const checks = [];
  if (isRedirect(response.status)) {
    addCheck(checks, "http_status", "fail", "redirect_rejected");
    return report(X402_BUDGET_AUDIT_PRODUCT, auditedUrl, checks, {
      bytes: { paymentRequiredValue: 0, headerBlock: http1HeaderBlock(response), paymentRequiredPassMax: PAYMENT_REQUIRED_PASS_MAX, paymentRequiredHardMax: PAYMENT_REQUIRED_HARD_MAX, headerBlockMax: HEADER_BLOCK_MAX },
    });
  }
  addCheck(checks, "http_status", response.status === 402 ? "pass" : "fail", "http_status");
  const paymentRequired = rawHeader(response.rawHeaders, "payment-required");
  const valueBytes = Buffer.byteLength(paymentRequired);
  if (!paymentRequired) addCheck(checks, "payment_required_missing", "fail", "payment_required_missing");
  else {
    const quote = decodePaymentRequired(paymentRequired);
    addCheck(checks, "payment_required_unreadable", quote ? "pass" : "fail", "payment_required_unreadable");
    const sizeStatus = valueBytes <= PAYMENT_REQUIRED_PASS_MAX ? "pass" : valueBytes <= PAYMENT_REQUIRED_HARD_MAX ? "warn" : "fail";
    addCheck(checks, "payment_required_bytes", sizeStatus, "payment_required_bytes");
    const bazaar = quote?.extensions?.bazaar;
    addCheck(checks, "bazaar_missing", bazaar && typeof bazaar === "object" && !Array.isArray(bazaar) ? "pass" : "fail", "bazaar_missing");
  }
  const headerBlock = http1HeaderBlock(response);
  addCheck(checks, "header_block_bytes", headerBlock <= HEADER_BLOCK_MAX ? "pass" : "fail", "header_block_bytes");
  addCheck(checks, "cors_origin", headerValue(response.headers, "access-control-allow-origin").trim() ? "pass" : "fail", "cors_origin");
  const exposed = headerValue(response.headers, "access-control-expose-headers").split(",").map((part) => part.trim().toLowerCase());
  addCheck(checks, "cors_expose", exposed.includes("payment-required") ? "pass" : "fail", "cors_expose");
  addCheck(checks, "mpp_challenge", /^\s*payment(?:\s|$)/i.test(headerValue(response.headers, "www-authenticate")) ? "pass" : "fail", "mpp_challenge");
  return report(X402_BUDGET_AUDIT_PRODUCT, auditedUrl, checks, {
    bytes: {
      paymentRequiredValue: valueBytes,
      headerBlock,
      paymentRequiredPassMax: PAYMENT_REQUIRED_PASS_MAX,
      paymentRequiredHardMax: PAYMENT_REQUIRED_HARD_MAX,
      headerBlockMax: HEADER_BLOCK_MAX,
    },
  });
}

const discoveryProperties = {
  ok: { type: "boolean" },
  product: { type: "string" },
  version: { type: "string" },
  decision: { type: "string" },
  url: { type: "string" },
  failures: { type: "array", items: { type: "string" } },
  fix: { type: "string" },
};

function discoverySchema(product, decisions) {
  return {
    type: "object",
    additionalProperties: true,
    properties: {
      ...discoveryProperties,
      product: { type: "string", const: product },
      decision: { type: "string", enum: decisions },
    },
    required: ["ok", "product", "version", "decision", "url", "failures", "fix"],
  };
}

export function sep2127AuditOutputSchema() {
  return discoverySchema(SEP2127_AUDIT_PRODUCT, ["pass", "fail"]);
}

export function x402BudgetAuditOutputSchema() {
  return discoverySchema(X402_BUDGET_AUDIT_PRODUCT, ["pass", "warn", "fail"]);
}

export const SEP2127_AUDIT_EXAMPLE = Object.freeze({
  ok: true,
  product: SEP2127_AUDIT_PRODUCT,
  version: CONFORMANCE_AUDIT_VERSION,
  decision: "pass",
  url: "https://example.com",
  failures: Object.freeze([]),
  fix: "No wire changes.",
});

export const X402_BUDGET_AUDIT_EXAMPLE = Object.freeze({
  ok: true,
  product: X402_BUDGET_AUDIT_PRODUCT,
  version: CONFORMANCE_AUDIT_VERSION,
  decision: "pass",
  url: "https://example.com/",
  failures: Object.freeze([]),
  fix: "No wire changes.",
});

const mcpReport = {
  ok: z.boolean(),
  product: z.string(),
  version: z.string(),
  decision: z.string(),
  url: z.string(),
  failures: z.array(z.string()),
  warnings: z.array(z.string()),
  fix: z.string(),
  checkedAt: z.string(),
};

export const sep2127AuditMcpOutputSchema = z.object({
  ...mcpReport,
  product: z.literal(SEP2127_AUDIT_PRODUCT),
  decision: z.enum(["pass", "fail"]),
}).passthrough();

export const x402BudgetAuditMcpOutputSchema = z.object({
  ...mcpReport,
  product: z.literal(X402_BUDGET_AUDIT_PRODUCT),
  decision: z.enum(["pass", "warn", "fail"]),
}).passthrough();
