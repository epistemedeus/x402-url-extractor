import { declaredClientToken } from "./caller-attribution.mjs";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { MCP_RECOVERY_TOOL } from "./idempotency-replay.mjs";
import { listMcpToolMetadata } from "./mcp-tool-metadata.mjs";

const METHOD = new Set(["initialize", "tools/list", "tools/call"]);
export const MODERN_MCP_PROTOCOL = "2026-07-28";
const PROTOCOL = new Set([...SUPPORTED_PROTOCOL_VERSIONS, MODERN_MCP_PROTOCOL]);
const OUTCOME = new Set(["ok", "payment_required", "tool_error", "rpc_error", "http_refusal", "notification_accepted", "unknown"]);
const ORIGIN = new Set(["internal", "owner_monitor", "scanner", "crawler", "external"]);
const VERSION = new Set(["versioned", "unrecognized", "absent"]);
const MAX_MEMBERS = 32;
const MAX_LATENCY_MS = 300_000;
const FIELDS = ["method", "unit", "tool", "outcome", "protocol", "declaredClient", "clientVersion", "latencyMs"];
const ROW_FIELDS = ["schemaVersion", "ts", "originClass", "validationMarkerVerified", "batch", "omittedMembers", "entries"];
const SCHEMA = "samedaydesk.mcp-funnel.v1";
const TOOLS = new Set(["unknown_tool", MCP_RECOVERY_TOOL, ...listMcpToolMetadata().map(({ name }) => name)]);

function idOf(message) {
  if (!Object.hasOwn(message, "id")) return undefined;
  const id = message.id;
  if (typeof id === "number" || typeof id === "string" || id === null) return id;
  return undefined;
}

function clientVersionCategory(value) {
  if (value == null) return "absent";
  if (typeof value !== "string" || value.length > 64) return "unrecognized";
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][a-z\d.-]{1,32})?$/i.test(value) ? "versioned" : "unrecognized";
}

export function observeMcpExchange(body, catalog, isPaymentRequired, started = performance.now()) {
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const entries = [];
  const byId = new Map();
  const seenIds = new Set();
  const duplicateIds = new Set();
  let omittedMembers = 0;
  for (const message of messages) {
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") continue;
    const id = idOf(message);
    const notification = !Object.hasOwn(message, "id");
    if (!notification && id !== undefined) {
      if (seenIds.has(id)) duplicateIds.add(id);
      else seenIds.add(id);
    }
    const method = METHOD.has(message.method) ? message.method : notification ? "notification" : null;
    if (!method) continue;
    if (entries.length === MAX_MEMBERS) {
      omittedMembers++;
      continue;
    }
    const initialize = !notification && method === "initialize";
    const tool = method === "tools/call"
      ? catalog.has(message.params?.name) && TOOLS.has(message.params.name) ? message.params.name : "unknown_tool"
      : null;
    const entry = {
      method,
      unit: notification ? "notification" : batch ? "batch_member" : "request",
      tool,
      outcome: "unknown",
      protocol: "unknown",
      declaredClient: initialize ? declaredClientToken(message.params?.clientInfo?.name) ?? "unknown" : "unknown",
      clientVersion: initialize ? clientVersionCategory(message.params?.clientInfo?.version) : "absent",
      latencyMs: 0,
    };
    entries.push(entry);
    if (!notification && id !== undefined) {
      if (!byId.has(id)) byId.set(id, entry);
    }
  }
  if (!entries.length) return null;
  const latencyMs = () => Math.max(0, Math.min(MAX_LATENCY_MS, Math.round(performance.now() - started)));
  let finished = false;

  return {
    observe(message, protocol = "unknown") {
      if (finished || message?.jsonrpc !== "2.0" || (!Object.hasOwn(message, "result") && !Object.hasOwn(message, "error"))) return;
      const id = idOf(message);
      const entry = byId.get(id);
      if (!entry || duplicateIds.has(id) || entry.outcome !== "unknown") return;
      entry.outcome = Object.hasOwn(message, "error") ? "rpc_error"
        : entry.method !== "tools/call" ? "ok"
          : isPaymentRequired(message.result) ? "payment_required" : message.result?.isError === true ? "tool_error" : "ok";
      const negotiated = entry.method === "initialize" ? message.result?.protocolVersion : protocol;
      entry.protocol = PROTOCOL.has(negotiated) ? negotiated : "unknown";
      entry.latencyMs = latencyMs();
    },
    finish({ status, sent }) {
      if (finished) return null;
      finished = true;
      byId.clear();
      duplicateIds.clear();
      for (const entry of entries) {
        if (!sent) {
          entry.outcome = "unknown";
          entry.protocol = "unknown";
        }
        if (entry.outcome !== "unknown") continue;
        if (sent && status === 202 && entry.unit === "notification") entry.outcome = "notification_accepted";
        else if (sent && status >= 400) entry.outcome = "http_refusal";
        entry.latencyMs = latencyMs();
      }
      return { batch, omittedMembers, entries };
    },
  };
}

export function canonicalMcpFunnelRow(value) {
  if (!value || !ROW_FIELDS.every(key => Object.hasOwn(value, key)) || Object.keys(value).length !== ROW_FIELDS.length
    || value.schemaVersion !== SCHEMA || !ORIGIN.has(value.originClass) || typeof value.validationMarkerVerified !== "boolean"
    || (value.validationMarkerVerified && value.originClass !== "internal")
    || typeof value.batch !== "boolean" || !Number.isSafeInteger(value.omittedMembers)
    || value.omittedMembers < 0 || value.omittedMembers > 100000
    || !Array.isArray(value.entries) || !value.entries.length || value.entries.length > MAX_MEMBERS
    || typeof value.ts !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.ts)
    || !Number.isFinite(Date.parse(value.ts)) || new Date(value.ts).toISOString() !== value.ts) return null;
  const entries = [];
  for (const row of value.entries) {
    if (!row || Object.keys(row).length !== FIELDS.length || !FIELDS.every(key => Object.hasOwn(row, key))
      || (!METHOD.has(row.method) && row.method !== "notification")
      || (row.unit !== "notification" && row.unit !== (value.batch ? "batch_member" : "request"))
      || (row.method === "notification" && row.unit !== "notification")
      || !OUTCOME.has(row.outcome) || (row.protocol !== "unknown" && !PROTOCOL.has(row.protocol))
      || (row.method === "tools/call" ? !TOOLS.has(row.tool) : row.tool !== null)
      || !VERSION.has(row.clientVersion) || !Number.isInteger(row.latencyMs) || row.latencyMs < 0 || row.latencyMs > MAX_LATENCY_MS
      || (row.declaredClient !== "unknown" && declaredClientToken(row.declaredClient) !== row.declaredClient)
      || ((row.method !== "initialize" || row.unit === "notification") && (row.declaredClient !== "unknown" || row.clientVersion !== "absent"))
    ) return null;
    entries.push(Object.freeze(Object.fromEntries(FIELDS.map(key => [key, row[key]]))));
  }
  return Object.freeze({
    schemaVersion: SCHEMA, ts: value.ts, originClass: value.originClass,
    validationMarkerVerified: value.validationMarkerVerified, batch: value.batch,
    omittedMembers: value.omittedMembers, entries: Object.freeze(entries),
  });
}

export function mcpFunnelRow(exchange, originClass, validationMarkerVerified, ts) {
  return canonicalMcpFunnelRow({ schemaVersion: SCHEMA, ts, originClass, validationMarkerVerified, ...exchange });
}

export function summarizeMcpFunnel(rows, cutoff, end, origins) {
  const populations = Object.fromEntries([...origins].map(origin => [origin, {
    observedHttpRequests: 0, rpcRequests: 0, batchMembers: 0, notifications: 0, omittedMembers: 0,
    authenticatedValidationRequests: 0, outcomes: {},
  }]));
  let firstObservedDay = null;
  for (const row of rows) {
    const time = Date.parse(row.ts);
    if (time < cutoff || time > end) continue;
    const day = row.ts.slice(0, 10);
    if (firstObservedDay === null || day < firstObservedDay) firstObservedDay = day;
    const counts = populations[row.originClass];
    counts.observedHttpRequests++;
    counts.omittedMembers += row.omittedMembers;
    if (row.validationMarkerVerified) counts.authenticatedValidationRequests++;
    for (const item of row.entries) {
      if (item.unit === "notification") counts.notifications++;
      else if (item.unit === "batch_member") counts.batchMembers++;
      else counts.rpcRequests++;
      const outcomes = counts.outcomes[item.method] ??= {};
      outcomes[item.outcome] = (outcomes[item.outcome] || 0) + 1;
    }
  }
  return { schemaVersion: SCHEMA, firstObservedDay, populations, handoffIssuance: "not_instrumented",
    coverage: "retained_mounted_exchanges_only", is_receipt: false };
}
