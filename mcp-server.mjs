// mcp-server.mjs: a PAID MCP server (streamable-HTTP) that exposes the same tools
// as our HTTP x402 routes, gated by x402, so MCP-enabled agent clients (Claude
// Desktop, Cursor, Windsurf, etc.) can discover them via `tools/list` (free) and
// pay-per-call via `tools/call` (x402). This reaches a buyer pool the HTTP/x402scan/
// Bazaar channels don't: agents wired through MCP.
//
// Design:
//  - Self-contained + mountable: `mountMcp(app, { facilitatorClient, network, payTo,
//    serverInfo, tools })`. server.js owns the price constants + tool handlers; this
//    module is generic. Reuses the SAME facilitator (CDP) -> USDC settles to OUR payTo.
//  - `tools/list` is FREE (protocol-level discovery). `tools/call` is x402-gated by
//    @x402/mcp's createPaymentWrapper: a call without payment returns a JSON-RPC
//    error (-32042, SEP-1036) carrying the x402 PaymentRequired in error.data; a call
//    WITH a signed payment in _meta["x402/payment"] is verified, executed, and settled.
//  - STATELESS streamable-HTTP: a fresh McpServer + transport per POST /mcp request
//    (sessionIdGenerator: undefined). The expensive async setup (resourceServer
//    initialize + buildPaymentRequirements per tool) is done ONCE at mount time.
//  - POST /mcp is exempt from the ordinary 16 KiB JSON parser. This route's
//    parser is the authoritative MCP JSON-RPC byte limit.
//
// Payment calls use @x402/mcp@2.34.0. The streamable HTTP server SDK is
// @modelcontextprotocol/sdk@1.32.2.

import { pageChangeServiceOutcome } from "./page-change-http.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { request as requestHttp } from "node:http";
import express from "express";
import { z } from "zod";
import { merchantMcpStandardSchema, setLegacyMcpToolList } from "./mcp-zod4-wire.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { gatewayMcpQuoteHelp, recordGatewayMcpRefusal } from "./caller-errors/gateway.mjs";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { DEFAULT_NEGOTIATED_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { x402ResourceServer } from "@x402/core/server";
import { PaymentRequiredV2Schema, NetworkSchemaV2 } from "@x402/core/schemas";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { MCP_PAYMENT_RESPONSE_META_KEY, createPaymentWrapper } from "@x402/mcp";
import { sealObservedMcpToolResult } from "./http-delivery-evidence/mcp-delivery.mjs";
import { attachMcpCallerResultFeedback, callerResultFeedbackMetaFromHeaders } from "./caller-result-feedback.mjs";
import { classifyDeclaredAgentDiscoverySource, listDeclaredAgentDiscoverySources } from "./commerce-events.mjs";
import { drainJournalObservations, journalObservationStatus, observeContinuationTransmission } from "./commerce-journal-admission.mjs";
import { readExtractBatchInputRefusalCode } from "./extract-batch.mjs";
import { MCP_RECOVERY_META, MCP_RECOVERY_TOOL, trackReplaySettlementAttempts } from "./idempotency-replay.mjs";
import { enterMcpAttribution, recordFacilitatorSettlement } from "./agentic-attribution-gateway.mjs";
import { assertPreparedMatchesProjection, projectMcpInventory } from "./mcp-catalog-projection.mjs";
import { MCP_JSON_RPC_MAX_BYTES, mcpJsonRpcOverlimitBody } from "./mcp-json-rpc-limit.mjs";
import { MCP_SERVER_INPUT_LIMITS } from "./mcp-tool-input-ceiling.mjs";
import { advertiseDeclaredHttpRoute } from "./mcp-tool-metadata.mjs";
import { MODERN_MCP_PROTOCOL, observeMcpExchange } from "./mcp-funnel.mjs";
import {
  buildRegisteredCatalog,
  createMcpTypedTelemetryAttempt,
  digestIssuedOffer,
  productSkuForTool,
  resourceForTool,
} from "./mcp-typed-telemetry-producer.mjs";

const mcpTypedAttemptAls = new AsyncLocalStorage();
const mcpFunnelAls = new AsyncLocalStorage();
const nativePaymentAuthorityAls = new AsyncLocalStorage();
const mcpHttpRequestAls = new AsyncLocalStorage();
const mcpFreePageChangeAls = new AsyncLocalStorage();
const mcpExtractionTrialAls = new AsyncLocalStorage();

const MCP_PAYMENT_META_KEY = "x402/payment";
const MAX_PAYMENT_SIGNATURE_HEADER_BYTES = 32 * 1024;
const UNREGISTERED_SENTINEL_BINDING = Object.freeze({
  tool: "x",
  productSku: "y",
  resource: "z",
  issuedOfferDigest: "0".repeat(64),
});

export function createX402ToolMeta(accepts) {
  if (!Array.isArray(accepts) || accepts.length === 0) {
    throw new Error("MCP x402 tool metadata requires at least one payment option");
  }
  return {
    x402: {
      paymentRequired: true,
      accepts,
    },
  };
}

/**
 * Bridge x402 clients that send the signed PaymentPayload in the standard
 * PAYMENT-SIGNATURE HTTP header but fail to mirror it into MCP tools/call
 * metadata. The existing @x402/mcp wrapper remains the only verifier and
 * settlement authority. A valid-looking header only becomes untrusted input
 * to that wrapper; it never bypasses payment verification.
 */
export function injectPaymentSignatureHeader(req) {
  const body = req?.body;
  if (!body || Array.isArray(body) || body.method !== "tools/call") return false;
  if (!body.params || typeof body.params !== "object" || Array.isArray(body.params)) return false;

  const existingMeta = body.params._meta;
  if (existingMeta && typeof existingMeta === "object" && existingMeta[MCP_PAYMENT_META_KEY]) {
    return false;
  }

  const raw = req.get?.("PAYMENT-SIGNATURE");
  if (typeof raw !== "string" || raw.length === 0) return false;
  if (Buffer.byteLength(raw, "utf8") > MAX_PAYMENT_SIGNATURE_HEADER_BYTES) return false;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) return false;

  let payment;
  try {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 0 || decoded.length > MAX_PAYMENT_SIGNATURE_HEADER_BYTES) return false;
    payment = JSON.parse(decoded.toString("utf8"));
  } catch {
    return false;
  }
  if (!payment || typeof payment !== "object" || Array.isArray(payment)) return false;
  if (!Number.isInteger(payment.x402Version) || !payment.payload || typeof payment.payload !== "object") {
    return false;
  }

  body.params._meta = {
    ...(existingMeta && typeof existingMeta === "object" && !Array.isArray(existingMeta) ? existingMeta : {}),
    [MCP_PAYMENT_META_KEY]: payment,
  };
  return true;
}

// Turn a tool's raw result object into an MCP tool result. Errors are returned as a
// clean structured ok:false payload (not thrown) so the caller always gets legible JSON.
export function asToolResult(obj, { structured = false } = {}) {
  const result = { content: [{ type: "text", text: JSON.stringify(obj) }] };
  if (structured && obj && typeof obj === "object" && !Array.isArray(obj)) {
    result.structuredContent = obj;
  }
  return result;
}

// A payment challenge is not a successful tool result. ok:true beside isError is.
export function isSuccessShapedStructuredContent(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (Number.isInteger(body.x402Version) && Array.isArray(body.accepts)) return false;
  if (body.ok === false || body.success === false || body.error || body.isError === true) return false;
  return body.ok === true || body.success === true;
}

export function withoutSuccessShapedStructuredContent(result) {
  if (!result || result.isError !== true) return result;
  if (!isSuccessShapedStructuredContent(result.structuredContent)) return result;
  const next = { ...result };
  delete next.structuredContent;
  next.content = [{
    type: "text",
    text: JSON.stringify({ ok: false, error: "tool_execution_failed", charged: false }),
  }];
  return next;
}

function isPaymentRequiredBody(body) {
  return Boolean(body)
    && typeof body === "object"
    && !Array.isArray(body)
    && Number.isInteger(body.x402Version)
    && Array.isArray(body.accepts);
}

// SettleResponse requires boolean success, a string
// transaction, and a network. Only that success object authorizes delivery of
// a priced native handler body. Boolean false is a known failure. Any other
// facilitator object is unproven. Neither hold invents a charge, a rollback,
// or a no-effect, and the unproven hold does not claim success:false.
function explicitFalseHold() {
  return {
    isError: true,
    content: [{
      type: "text",
      text: JSON.stringify({
        ok: false,
        error: "settlement_unsuccessful",
        settlementSuccess: false,
      }),
    }],
    _meta: {
      [MCP_PAYMENT_RESPONSE_META_KEY]: { success: false },
    },
  };
}

function unprovenHold() {
  return {
    isError: true,
    content: [{
      type: "text",
      text: JSON.stringify({
        ok: false,
        error: "settlement_unproven",
      }),
    }],
    _meta: {},
  };
}

function settlementProof(result) {
  const proof = result?._meta?.[MCP_PAYMENT_RESPONSE_META_KEY];
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return null;
  return proof;
}

export function authoritativeSettlementSuccess(proof) {
  return Boolean(proof)
    && proof.success === true
    && typeof proof.transaction === "string"
    && typeof proof.network === "string"
    && NetworkSchemaV2.safeParse(proof.network).success;
}

function parsedContentObject(result) {
  const text = result?.content?.[0]?.text;
  if (typeof text !== "string" || text.length === 0 || text[0] !== "{") return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

// The HTTP bridge receives only the configured loopback route, whose payment
// middleware owns admission. An explicit failure still must not deliver a body.
export function withholdExplicitFalseSettlement(result) {
  const proof = settlementProof(result);
  return proof?.success === false ? explicitFalseHold() : result;
}

function canonicalToolFailure() {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({
    ok: false, error: "tool_execution_failed",
  }) }], _meta: {} };
}

// Never infer authority from arbitrary content, isError, or caller metadata.
// Production passes a private per-call record filled by the real handler and
// the official resource-server settlement hook. Without it, hold the body.
export function withholdUnprovenNativeSettlement(result, authority = null) {
  if (!authority) return unprovenHold();
  const proof = authority.settlement;
  // Official skipHandler/replay hooks can still settle successfully without
  // invoking the handler. Actual settlement authority takes precedence.
  if (authoritativeSettlementSuccess(proof) && proof.network === authority.network) return result;
  if (proof?.success === false) return explicitFalseHold();
  if (authority.handlerFailed === true) return canonicalToolFailure();
  if (authority.handlerInvoked === false && !authority.settlementAttempted) {
    const challenge = PaymentRequiredV2Schema.parse(authority.challenge);
    return { isError: true, content: [{ type: "text", text: JSON.stringify(challenge) }],
      structuredContent: challenge };
  }
  return unprovenHold();
}

function deliveredSettlementHold(result) {
  const body = parsedContentObject(result);
  if (body?.error === "settlement_unsuccessful" || body?.error === "settlement_unproven") return body.error;
  return null;
}

function noteDeliveredApplicationError(attempt, result) {
  if (!attempt || result?.isError !== true) return;
  // A withheld settlement is not an application failure. Boolean false stays
  // failed. An unproven hold stays unknown.
  if (deliveredSettlementHold(result)) return;
  const proof = settlementProof(result);
  if (proof && proof.success === false) return;
  attempt.overrideFinalApplicationError();
}

// Official Client.callTool validates structuredContent against outputSchema even when
// isError is true. A body that schema rejects, including an x402 payment challenge,
// stays in content text so an ordinary pay() can read it. A body the schema accepts
// stays structured, including a real tool error. Tools with no outputSchema are unchanged.
// At 884587ba the sealed 0.1.2 caller required opportunity_preflight to throw -32602.
// That was a harness observation of this mismatch, not a reason to keep the invalid object.
export function withoutSchemaRejectedErrorStructuredContent(result, outputSchema) {
  if (!result || result.isError !== true || !outputSchema) return result;
  const body = result.structuredContent;
  if (!body || typeof body !== "object" || Array.isArray(body)) return result;
  let accepted = false;
  try {
    accepted = typeof outputSchema.safeParse === "function" && outputSchema.safeParse(body).success === true;
  } catch {
    accepted = false;
  }
  if (accepted) return result;
  const next = { ...result };
  delete next.structuredContent;
  const text = next.content?.[0]?.text;
  if (typeof text !== "string") {
    next.content = [{ type: "text", text: JSON.stringify(body) }];
  }
  return next;
}

export function unknownRegisteredToolError(body, catalog) {
  if (!isJsonRpcObject(body) || body.jsonrpc !== "2.0" || body.method !== "tools/call") return null;
  if (!jsonRpcHasId(body)) return null;
  const name = jsonRpcToolName(body);
  if (typeof name !== "string" || name.length === 0) return null;
  if (catalog?.has?.(name)) return null;
  return {
    jsonrpc: "2.0",
    id: body.id,
    error: { code: -32602, message: "Unknown tool" },
  };
}

/**
 * Modest, generic repair for clients that JSON-stringify array/object tool
 * arguments. Only parses when the live Zod field expects an array/object and
 * the supplied value is a JSON-encoded array/object string. Current scalar
 * tools remain unchanged.
 */
export function reviveJsonStructuredArgs(args, inputSchema = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) return args;
  const next = { ...args };
  for (const [key, schema] of Object.entries(inputSchema)) {
    if (!(key in next)) continue;
    const value = next[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!(trimmed.startsWith("[") || trimmed.startsWith("{"))) continue;
    const inner = schema instanceof z.ZodOptional || schema instanceof z.ZodDefault ? schema.unwrap() : schema;
    if (!(inner instanceof z.ZodArray || inner instanceof z.ZodObject)) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (inner instanceof z.ZodArray && Array.isArray(parsed)) next[key] = parsed;
      if (inner instanceof z.ZodObject && parsed && typeof parsed === "object" && !Array.isArray(parsed)) next[key] = parsed;
    } catch {
      /* leave the original string for schema validation to reject */
    }
  }
  return next;
}

function withRevivedArgs(handler, inputSchema) {
  return async (args, extra) => handler(reviveJsonStructuredArgs(args, inputSchema), extra);
}

function boundedGetArguments(args, maxBytes) {
  const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : 2048;
  if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "invalid_arguments" };
  const keys = Object.keys(args);
  if (keys.length > 8) return { error: "request_arguments_too_large" };
  const params = new URLSearchParams();
  for (const key of [...keys].sort()) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)) return { error: "invalid_arguments" };
    const value = args[key];
    if (typeof value !== "string" || value.length === 0 || value.length > 200) return { error: "invalid_arguments" };
    params.append(key, value);
  }
  const query = params.toString();
  if (Buffer.byteLength(query) > cap) return { error: "request_arguments_too_large" };
  return { query };
}

// Project only explicitly configured tools onto an existing paid HTTP route.
// The HTTP route owns admission, payment, replay and source work; do not also
// enter the MCP payment wrapper. No caller-controlled target URL is accepted.
// GET arguments are bounded scalar query keys on that fixed path. POST bodies
// stay the existing bridge.
function httpRouteToolHandler(tool, baseUrl) {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(base.hostname)) {
    throw new Error("MCP HTTP bridge requires a loopback HTTP origin");
  }
  const route = tool.paidHttp;
  const method = String(route.method || "");
  if (!["GET", "POST"].includes(method) || !/^\/(?!\/)[^?#]*$/.test(route.path)) throw new Error("invalid MCP HTTP route");
  const resource = new URL(route.resourceUrl);
  if (resource.protocol !== "https:" || resource.pathname !== route.path || resource.search || resource.hash || resource.username || resource.password) {
    throw new Error("MCP HTTP bridge requires a fixed public HTTPS resource");
  }
  return async (_args, extra) => {
    const request = mcpHttpRequestAls.getStore();
    const refuse = (result) => {
      void recordGatewayMcpRefusal(request?.headers?.["x-pilot-qa"], request?.headers?.["commons-qa"]);
      return result;
    };
    let requestPath = route.path;
    let body = null;
    if (method === "GET") {
      const bounded = boundedGetArguments(_args, route.maxRequestBytes);
      if (bounded.error) {
        return refuse({ ...asToolResult({ ok: false, error: bounded.error, charged: false }), isError: true });
      }
      requestPath = bounded.query ? `${route.path}?${bounded.query}` : route.path;
    } else {
      body = JSON.stringify(request?.body?.params?.arguments ?? _args);
      if (Buffer.byteLength(body) > route.maxRequestBytes) {
        return refuse({ ...asToolResult({ ok: false, error: "request_body_too_large", charged: false }), isError: true });
      }
    }
    const headers = { host: resource.host, "x-forwarded-proto": "https", "x-samedaydesk-referral-hop": "1" };
    if (method === "POST") headers["content-type"] = "application/json";
    // Retain only a canonical, caller-declared source on the existing HTTP
    // writer. Never forward owner tokens, identity headers or arbitrary labels.
    const sourceHeader = request?.headers?.["x-samedaydesk-agent-source"];
    const declaredSource = typeof sourceHeader === "string" ? classifyDeclaredAgentDiscoverySource(sourceHeader) : null;
    const declaredHeader = listDeclaredAgentDiscoverySources().find(({ source }) => source === declaredSource);
    if (declaredHeader) headers["x-samedaydesk-agent-source"] = declaredHeader.value;
    for (const name of ["authorization", "payment-signature", "x-payment", "x-payment-signature"]) {
      const value = request?.headers?.[name];
      if (typeof value === "string") headers[name] = value;
    }
    const payment = extra?._meta?.[MCP_PAYMENT_META_KEY];
    if (payment) headers["payment-signature"] = Buffer.from(JSON.stringify(payment)).toString("base64");
    if (headers.authorization && (headers["payment-signature"] || headers["x-payment"] || headers["x-payment-signature"])) {
      return refuse({ ...asToolResult({ ok: false, error: "choose_one_payment_rail", charged: false }), isError: true });
    }
    for (const name of ["payment-signature", "x-payment", "x-payment-signature"]) {
      if (!headers[name]) continue;
      try {
        const credential = JSON.parse(Buffer.from(headers[name], "base64").toString("utf8"));
        if (credential.resource?.url !== `${resource.origin}${requestPath}`) throw new Error("wrong resource");
      } catch {
        return refuse({ ...asToolResult({ ok: false, error: "payment_resource_mismatch", charged: false,
          resource: resource.href }), isError: true });
      }
    }
    try {
      const response = await new Promise((resolve, reject) => {
        const req = requestHttp(new URL(requestPath, base), { method, headers,
          signal: AbortSignal.timeout(60_000) }, resolve);
        req.on("error", reject);
        req.end(body ?? undefined);
      });
      request?.agentReferral?.observeResponse({
        statusCode: response.statusCode,
        getHeader: name => response.headers[name],
      }, route.path);
      const chunks = [];
      let bytes = 0;
      for await (const part of response) {
        bytes += part.length;
        if (bytes > route.maxResponseBytes) { response.destroy(); throw new Error("HTTP bridge response exceeds ceiling"); }
        chunks.push(part);
      }
      // Use the canonical v2 offer, not the legacy discovery body (which adds
      // non-payment fields to accepts.extra and cannot be echoed as v2 terms).
      const quote = response.statusCode === 402 && response.headers["payment-required"];
      const value = quote
        ? JSON.parse(Buffer.from(quote, "base64").toString("utf8"))
        : JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const publicHeaders = {};
      for (const name of ["www-authenticate", "payment-receipt", "payment-required", "payment-response"]) {
        if (typeof response.headers[name] === "string") publicHeaders[name] = response.headers[name];
      }
      // A semantic refusal is not a paid-200 body. The success outputSchema rejects
      // it, so the exact JSON stays in text and isError stays true.
      const structured = readExtractBatchInputRefusalCode(value) === null;
      const result = withoutSuccessShapedStructuredContent({ ...asToolResult(value, { structured }),
        ...(!(response.statusCode >= 200 && response.statusCode < 300) || value.error ? { isError: true } : {}),
        _meta: { "samedaydesk/http": { resource: resource.href, status: response.statusCode, headers: publicHeaders } } });
      if (quote) result.content[0].text = JSON.stringify(gatewayMcpQuoteHelp(value));
      const feedbackMeta = callerResultFeedbackMetaFromHeaders(response.headers);
      if (feedbackMeta) result._meta["samedaydesk/caller-result-feedback"] = feedbackMeta;
      const proof = response.headers["payment-response"];
      if (proof) {
        try { result._meta["x402/payment-response"] = JSON.parse(Buffer.from(proof, "base64").toString("utf8")); }
        catch { /* never fabricate settlement evidence */ }
      }
      return result;
    } catch {
      return withoutSuccessShapedStructuredContent({ ...asToolResult({ ok: false, error: "paid_http_outcome_unresolved", charged: null,
        boundary: "Do not create a replacement payment automatically. Retry only the identical authorized request." }), isError: true });
    }
  };
}

function isJsonRpcObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonRpcHasId(body) {
  return isJsonRpcObject(body) && Object.hasOwn(body, "id");
}

function jsonRpcToolName(body) {
  const name = body?.params?.name;
  return typeof name === "string" ? name : null;
}

function isJsonRpcResponseMessage(message) {
  return (
    isJsonRpcObject(message)
    && message.jsonrpc === "2.0"
    && Object.hasOwn(message, "id")
    && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))
    && !Object.hasOwn(message, "method")
  );
}

function paymentRequiredFromToolResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) || result.isError !== true) return null;
  if (isPaymentRequiredBody(result.structuredContent)) return result.structuredContent;
  const text = result.content?.[0]?.text;
  if (typeof text !== "string" || text.length === 0 || text[0] !== "{") return null;
  try {
    const parsed = JSON.parse(text);
    return isPaymentRequiredBody(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isTypedPaymentRequiredResult(result) {
  return paymentRequiredFromToolResult(result) !== null;
}

function classifyOutboundKind(message) {
  if (Object.hasOwn(message, "error")) return "transport_error";
  if (isTypedPaymentRequiredResult(message.result)) return "payment_required";
  return "tool_result";
}

function mcpTrialNote(tool) {
  if (!tool?.extractionTrialOperation) return () => {};
  try {
    const begin = mcpExtractionTrialAls.getStore()?.begin;
    return typeof begin === "function" ? (begin() || (() => {})) : () => {};
  } catch {
    return () => {};
  }
}

function freeUnpaidHandler(tool) {
  return async (args) => {
    const note = mcpTrialNote(tool);
    try {
      const value = await tool.run(args, note);
      if (tool.name === "page_change") {
        try {
          mcpFreePageChangeAls.getStore()?.(
            pageChangeServiceOutcome(value),
            typeof value?.error === "string" ? value.error : undefined,
          );
        } catch { /* Optional measurement. */ }
      }
      const failed = !value || value.ok === false || Boolean(value.error);
      return withoutSuccessShapedStructuredContent({
        ...asToolResult(value, { structured: !failed }),
        ...(failed ? { isError: true } : {}),
      });
    } catch (error) {
      if (tool.name === "page_change") {
        try {
          mcpFreePageChangeAls.getStore()?.(
            pageChangeServiceOutcome(null, error),
            typeof error?.code === "string" ? error.code : undefined,
          );
        } catch { /* Optional measurement. */ }
      }
      return withoutSuccessShapedStructuredContent({
        ...asToolResult({
          ok: false,
          error: String(error?.message || error),
          charged: false,
        }),
        isError: true,
      });
    }
  };
}

function baselinePaidHandler(tool) {
  return async (args) => {
    if (tool.returnMcpResult) return tool.run(args);
    try {
      return withoutSuccessShapedStructuredContent(asToolResult(await tool.run(args), { structured: Boolean(tool.outputSchema) }));
    } catch (e) {
      return withoutSuccessShapedStructuredContent({ ...asToolResult({ ok: false, error: String(e?.message || e), charged: false }), isError: true });
    }
  };
}

function observedPaidHandler(tool) {
  return async (args) => {
    const attempt = mcpTypedAttemptAls.getStore();
    attempt?.handlerStarted();
    if (tool.returnMcpResult) {
      try {
        const result = await tool.run(args);
        attempt?.handlerFinished({ isError: result?.isError === true });
        return result;
      } catch (error) {
        attempt?.handlerThrew();
        throw error;
      }
    }
    try {
      const result = withoutSuccessShapedStructuredContent(asToolResult(await tool.run(args), { structured: Boolean(tool.outputSchema) }));
      attempt?.handlerFinished({ isError: result?.isError === true });
      return result;
    } catch (e) {
      attempt?.handlerThrew();
      return withoutSuccessShapedStructuredContent({ ...asToolResult({ ok: false, error: String(e?.message || e), charged: false }), isError: true });
    }
  };
}

function registerOfficialLifecycleHooks(resourceServer) {
  resourceServer.onAfterVerify((context) => {
    const result = context?.result;
    mcpTypedAttemptAls.getStore()?.observeVerifyOutcome({
      isValid: result?.isValid === true,
      skipHandler: Boolean(result?.skipHandler),
    });
    return undefined;
  });
  resourceServer.onVerifyFailure(() => {
    mcpTypedAttemptAls.getStore()?.observeVerifyOutcome({ isValid: false });
    return undefined;
  });
  resourceServer.onAfterSettle((context) => {
    const result = context?.result;
    const requirements = context?.requirements;
    const success = result?.success === true ? true : result?.success === false ? false : undefined;
    const transaction = typeof result?.transaction === "string" ? result.transaction : undefined;
    const amount = typeof result?.amount === "string"
      ? result.amount
      : typeof requirements?.amount === "string"
        ? requirements.amount
        : null;
    mcpTypedAttemptAls.getStore()?.observeSettleOutcome({
      success,
      settlementReference: success === true ? transaction : undefined,
      facilitatorSettlement: success === true ? {
        transaction: transaction ?? null,
        network: typeof result?.network === "string" ? result.network : null,
        amount,
        asset: typeof requirements?.asset === "string" ? requirements.asset : null,
        payee: typeof requirements?.payTo === "string" ? requirements.payTo : null,
      } : null,
    });
    return undefined;
  });
  resourceServer.onSettleFailure(() => {
    const refused = nativePaymentAuthorityAls.getStore()?.facilitatorRefused === true;
    mcpTypedAttemptAls.getStore()?.observeSettleOutcome({ success: refused ? false : undefined });
    return undefined;
  });
  resourceServer.onVerifiedPaymentCanceled(() => {
    mcpTypedAttemptAls.getStore()?.observeVerifiedCancellation();
    return undefined;
  });
}

function observeNativeFacilitatorSettlement(client) {
  return {
    getSupported: (...args) => client.getSupported(...args),
    verify: (...args) => client.verify(...args),
    async settle(...args) {
      const authority = nativePaymentAuthorityAls.getStore();
      if (authority) {
        authority.settlementAttempted = true;
        authority.facilitatorRefused = false;
      }
      const reply = await client.settle(...args);
      // Core 2.29 calls the same failure hook for false and indeterminate
      // replies. Preserve that distinction before the SDK translates it.
      if (authority) authority.facilitatorRefused = reply?.success === false && reply.errorReason !== "settlement_pending";
      return reply;
    },
  };
}

function createTypedTelemetryLifecycle(onAppend, { jsonResponse = false } = {}) {
  let sealed = false;
  let failures = 0;
  const pending = new Set();

  function finishEntry(entry) {
    if (entry.finished) return;
    entry.finished = true;
    pending.delete(entry);
    entry.resolve();
  }

  function invokeUser(decision, requestAttribution, declaredSource, delivery, facilitatorSettlement, entry) {
    let assimilated;
    try {
      // Assimilate without probing result.then first: a throwing `then` accessor
      // or Proxy trap is consumed by the resolving functions as a rejection and
      // stays inside this failure-safe terminal path.
      assimilated = Promise.resolve(onAppend(decision, requestAttribution, declaredSource, delivery, facilitatorSettlement));
    } catch {
      failures += 1;
      finishEntry(entry);
      return;
    }
    assimilated.then(
      () => finishEntry(entry),
      () => {
        failures += 1;
        finishEntry(entry);
      },
    );
  }

  function schedule(decision, requestAttribution = null, declaredSource = null, delivery = null, facilitatorSettlement = null) {
    if (sealed || typeof onAppend !== "function") return;
    let resolve;
    const done = new Promise((next) => {
      resolve = next;
    });
    const entry = { done, resolve, finished: false, timer: null };
    pending.add(entry);
    const launch = () => {
      entry.timer = null;
      invokeUser(decision, requestAttribution, declaredSource, delivery, facilitatorSettlement, entry);
    };
    if (jsonResponse && decision?.result !== "paid_success") {
      queueMicrotask(launch);
      return;
    }
    entry.timer = setTimeout(launch, 8);
  }

  async function drain({ timeoutMs } = {}) {
    const inFlight = [...pending];
    if (inFlight.length === 0) {
      return { drained: true, pending: 0, failures };
    }
    const wait = Promise.all(inFlight.map((entry) => entry.done));
    const budget = Number(timeoutMs);
    if (!Number.isFinite(budget)) {
      await wait;
      return { drained: pending.size === 0, pending: pending.size, failures };
    }
    let timer;
    try {
      const timedOut = await Promise.race([
        wait.then(() => false),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(true), Math.max(0, budget));
        }),
      ]);
      const left = pending.size;
      return {
        drained: timedOut === false && left === 0,
        pending: left,
        failures,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    schedule,
    status: () => ({ drained: pending.size === 0, pending: pending.size, failures }),
    flush: (options) => drain(options),
    shutdown(options) {
      sealed = true;
      return drain(options);
    },
  };
}

function sealToolResultForSend(message, attempt, callerResultFeedbackKey) {
  if (!attempt || !isJsonRpcResponseMessage(message)) return null;
  if (classifyOutboundKind(message) !== "tool_result") return null;
  try {
    const delivery = sealObservedMcpToolResult({
      tool: attempt.binding?.tool,
      productSku: attempt.binding?.productSku,
      resource: attempt.binding?.resource,
      issuedOfferDigest: attempt.binding?.issuedOfferDigest,
      callId: Object.hasOwn(message, "id") ? message.id : null,
      result: message.result,
      settlementReference: attempt.readSettlementReference?.() || null,
    });
    const eligible = attempt.acceptsCallerResultFeedback?.() === true;
    const attached = attachMcpCallerResultFeedback(message.result, {
      key: callerResultFeedbackKey,
      observation: delivery,
      eligible,
    });
    const reference = attempt.readSettlementReference?.() || null;
    return {
      delivery,
      attached: attached === true,
      reference: eligible && typeof reference === "string" ? reference : null,
    };
  } catch {
    return null;
  }
}

function noteEstablishedContinuation(dataDir, reference, transmission) {
  // The tool result is already handed to the transport. Do not await the
  // measurement on the send path; the typed lifecycle drain owns it.
  observeContinuationTransmission(dataDir, {
    settlementReference: reference,
    transmission,
  });
}

async function drainMountedContinuation(dataDir, options) {
  return drainJournalObservations(dataDir, options);
}

function decorateTransportSend(transport, attempt, callerResultFeedbackKey = "", dataDir = "") {
  const originalSend = transport.send;
  let used = false;
  transport.send = async function typedSend(message, options) {
    const prepared = used ? null : sealToolResultForSend(message, attempt, callerResultFeedbackKey);
    let delegateResult;
    try {
      delegateResult = await originalSend.call(this, message, options);
    } catch (error) {
      if (attempt && !used) {
        used = true;
        attempt.noteTransportError();
        attempt.finalize({ kind: "transport_error" });
      }
      // The delegate rejected the send. Leave continuationTransmission absent
      // (unknown). That is not a caller refusing feedback.
      throw error;
    }
    if (attempt && !used && isJsonRpcResponseMessage(message)) {
      used = true;
      const kind = classifyOutboundKind(message);
      if (kind === "tool_result") {
        try {
          noteDeliveredApplicationError(attempt, message.result);
          if (prepared?.delivery) attempt.noteToolDelivery(prepared.delivery);
        } catch {
          // Delivery capture must not change the MCP response.
        }
        if (prepared?.reference) {
          noteEstablishedContinuation(
            dataDir,
            prepared.reference,
            prepared.attached === true ? "transmitted" : "not_transmitted",
          );
        }
      }
      attempt.finalize({
        responseId: Object.hasOwn(message, "id") ? message.id : null,
        kind,
      });
    }
    return delegateResult;
  };
}

function observeFunnelSend(transport, exchange, protocol) {
  if (!exchange) return;
  const original = transport.send;
  transport.send = function (message, options) {
    try { exchange.observe(message, protocol); } catch { /* Observational only. */ }
    return original.call(this, message, options);
  };
}

function createTypedAttemptForBody(body, catalog, onAppend, requestAttribution = null, declaredSource = null) {
  if (!isJsonRpcObject(body) || body.jsonrpc !== "2.0" || body.method !== "tools/call") {
    return { attempt: null };
  }
  const toolName = jsonRpcToolName(body);
  const registered = toolName ? catalog.get(toolName) : null;
  if (registered?.free === true) return { attempt: null };
  const hasId = jsonRpcHasId(body);
  const binding = registered?.binding ?? UNREGISTERED_SENTINEL_BINDING;
  const attempt = createMcpTypedTelemetryAttempt({
    binding,
    request: {
      jsonrpc: "2.0",
      hasId,
      id: hasId ? body.id : null,
      method: "tools/call",
    },
    // The inner HTTP request owns paidHttp source attribution. Preserve typed
    // diagnostics, but never attach a second source count to that same hop.
    onAppend: (decision, delivery, facilitatorSettlement) => onAppend(
      decision,
      requestAttribution,
      registered?.httpOwned ? null : declaredSource,
      registered?.httpOwned ? null : delivery,
      facilitatorSettlement,
    ),
  });
  if (!hasId) {
    attempt.finalize({ responseId: null, kind: "no_response" });
    return { attempt: null };
  }
  return { attempt };
}

function advertisedToolDescription(tool) {
  const paid = tool.paidHttp && typeof tool.paidHttp === "object" ? tool.paidHttp : null;
  const declared = tool.declaredRoute && typeof tool.declaredRoute === "object" ? tool.declaredRoute : null;
  if (!paid && !declared) return tool.description;
  if (paid && declared) {
    const paidMethod = String(paid.method || "").toUpperCase();
    const declaredMethod = String(declared.method || "").toUpperCase();
    let paidUrl;
    try {
      paidUrl = new URL(String(paid.resourceUrl || ""));
    } catch {
      throw new Error(`mcp_route_declaration_disagrees:${tool.name}`);
    }
    if (paidMethod !== declaredMethod || paid.path !== declared.path || paidUrl.pathname !== declared.path) {
      throw new Error(`mcp_route_declaration_disagrees:${tool.name}`);
    }
  }
  const source = declared || { method: paid.method, path: paid.path, resourceUrl: paid.resourceUrl };
  return advertiseDeclaredHttpRoute(tool.description, source);
}

/**
 * Mount a paid MCP server at POST /mcp on an existing Express app.
 *
 * @param {import('express').Express} app
 * @param {object} cfg
 * @param {object} cfg.facilitatorClient - the SAME HTTPFacilitatorClient server.js uses (CDP)
 * @param {string} cfg.network          - CAIP-2, e.g. "eip155:8453"
 * @param {string} cfg.payTo            - our wallet; USDC settles here
 * @param {{name:string,version:string}} cfg.serverInfo
 * @param {Array<{name:string,title?:string,description:string,price:string,inputSchema:Record<string,z.ZodTypeAny>,run:(args:any)=>Promise<any>,tags?:string[]}>} cfg.tools
 * @returns {Promise<{toolCount:number}>}
 */
async function prepareMerchantMcp({
  facilitatorClient,
  network,
  payTo,
  serverInfo,
  tools,
  typedTelemetry = null,
  createFreePageChangeObserver = null,
  streamableHttpOptions = undefined,
  configureResourceServer = null,
  httpBaseUrl = null,
  callerResultFeedbackKey = "",
  commerceDataDir = "",
  // Inject the existing HTTP replay journal. No second store or automatic
  // task backend is constructed by this optional native-result port.
  nativeRecovery = null,
  observeExtractionTrial = null,
} = {}) {
  const recoveryJournal = nativeRecovery?.journal;
  const recoveryScope = nativeRecovery ? {
    endpointUrl: nativeRecovery.endpointUrl,
    tenantId: nativeRecovery.tenantId,
  } : null;
  const recoveryProfile = nativeRecovery ? recoveryJournal?.mcpRecoveryProfile(recoveryScope) : null;
  if (nativeRecovery && (!recoveryProfile || typeof recoveryJournal.runMcpTool !== "function"
    || typeof recoveryJournal.recoverMcpResult !== "function")) throw new Error("native_recovery_journal_required");
  const typedEnabled = typedTelemetry?.enabled === true;
  const jsonResponse = streamableHttpOptions?.enableJsonResponse === true;
  const typedLifecycle = typedEnabled
    ? createTypedTelemetryLifecycle(typedTelemetry.onAppend, { jsonResponse })
    : null;
  const onAppend = typedLifecycle
    ? (decision, requestAttribution, declaredSource, delivery, facilitatorSettlement) => typedLifecycle.schedule(
      decision,
      requestAttribution,
      declaredSource,
      delivery,
      facilitatorSettlement,
    )
    : undefined;
  const paidTools = tools.filter((tool) => tool?.free !== true);
  const freeTools = tools.filter((tool) => tool?.free === true);
  const catalogByName = buildRegisteredCatalog(paidTools);
  for (const tool of freeTools) {
    if (!tool?.name || catalogByName.has(tool.name)) {
      throw new Error(`free MCP tool collides with a paid tool: ${tool?.name || "unnamed"}`);
    }
    catalogByName.set(tool.name, {
      tool: tool.name,
      productSku: `samedaydesk-${String(tool.name).replaceAll("_", "-")}`,
      resource: `mcp://tool/${tool.name}`,
      free: true,
      binding: null,
      httpOwned: false,
    });
  }

  // Dedicated resource server for MCP, sharing the facilitator with the HTTP routes.
  const nativeFacilitator = observeNativeFacilitatorSettlement(nativeRecovery
    ? trackReplaySettlementAttempts(facilitatorClient) : facilitatorClient);
  const resourceServer = new x402ResourceServer(nativeFacilitator).register(network, new ExactEvmScheme());
  await resourceServer.initialize();
  if (typeof configureResourceServer === "function") {
    await configureResourceServer(resourceServer);
  }
  if (typedEnabled) registerOfficialLifecycleHooks(resourceServer);
  resourceServer.onAfterSettle(recordFacilitatorSettlement);
  resourceServer.onAfterSettle((context) => {
    const authority = nativePaymentAuthorityAls.getStore();
    if (authority) { authority.settlement = context?.result; authority.settlementAttempted = true; }
    return undefined;
  });

  resourceServer.onSettleFailure(() => {
    const authority = nativePaymentAuthorityAls.getStore();
    if (authority) {
      authority.settlementAttempted = true;
      if (authority.facilitatorRefused) authority.settlement = { success: false };
    }
    return undefined;
  });

  // Pre-build the paid wrapper for each tool ONCE (buildPaymentRequirements is async).
  const prepared = [];
  for (const t of paidTools) {
    const registered = catalogByName.get(t.name);
    const accepts = await resourceServer.buildPaymentRequirements({
      scheme: "exact",
      network,
      payTo,
      price: t.price,
    });
    const issuedOfferDigest = digestIssuedOffer(accepts, registered);
    if (!issuedOfferDigest) {
      throw new Error(`issued offer digest missing for registered tool ${t.name}`);
    }
    const binding = Object.freeze({
      tool: registered.tool,
      productSku: registered.productSku,
      resource: registered.resource,
      issuedOfferDigest,
    });
    catalogByName.set(t.name, { ...registered, binding, issuedOfferDigest, httpOwned: Boolean(t.paidHttp) });
    const paid = createPaymentWrapper(resourceServer, {
      accepts,
      resource: {
        url: resourceForTool(t.name),
        description: t.description,
        mimeType: "application/json",
        serviceName: serverInfo.name,
        tags: t.tags,
      },
    });
    // paid(handler) -> MCP tool callback (args, extra) that verifies payment (from
    // extra._meta), runs the handler, then settles. We catch handler errors and return
    // a structured ok:false so a paid call never yields an opaque failure.
    const nativeHandler = typedEnabled ? observedPaidHandler(t) : baselinePaidHandler(t);
    const trackedHandler = async (...args) => {
      const authority = nativePaymentAuthorityAls.getStore();
      if (authority) authority.handlerInvoked = true;
      try {
        const value = await nativeHandler(...args);
        if (authority) authority.handlerFailed = value?.isError === true;
        return value;
      } catch (error) {
        if (authority) authority.handlerFailed = true;
        throw error;
      }
    };
    const settled = t.paidHttp ? httpRouteToolHandler(t, httpBaseUrl) : paid(trackedHandler);
    // This challenge is constructed from this tool's validated public offer,
    // never copied from a handler result or request-supplied challenge shape.
    const nativeChallenge = PaymentRequiredV2Schema.parse({ x402Version: 2,
      resource: { url: resourceForTool(t.name), description: t.description, mimeType: "application/json" },
      accepts });
    const inner = async (args, extra) => {
      if (t.paidHttp) return withholdExplicitFalseSettlement(await settled(args, extra));
      const authority = { handlerInvoked: false, handlerFailed: false,
        settlement: null, settlementAttempted: false, network, challenge: nativeChallenge };
      return nativePaymentAuthorityAls.run(authority, async () => {
        try { return withholdUnprovenNativeSettlement(await settled(args, extra), authority); }
        catch { return withholdUnprovenNativeSettlement(undefined, authority); }
      });
    };
    const recoverable = nativeRecovery && !t.paidHttp ? async (args, extra) => {
      const request = mcpHttpRequestAls.getStore();
      return recoveryJournal.runMcpTool({ name: t.name,
        arguments: request?.body?.params?.arguments ?? args,
        payment: extra?._meta?.[MCP_PAYMENT_META_KEY], scope: recoveryScope,
        context: extra?._meta?.["samedaydesk/recovery-call"] ?? null }, () => inner(args, extra));
    } : inner;
    const revived = withRevivedArgs(recoverable, t.inputSchema);
    // The recovery journal already classified this result. Strip only the copy
    // returned to the client, after that classification.
    const exposeOfficialResult = (result) => (
      t.outputSchema
        ? withoutSchemaRejectedErrorStructuredContent(result, t.outputSchema)
        : result
    );
    const handler = typedEnabled
      ? async (args, extra) => {
        const attempt = mcpTypedAttemptAls.getStore();
        if (!t.paidHttp) attempt?.markPaidWrapperEntered();
        if (attempt && extra && Object.hasOwn(extra, "requestId")) {
          attempt.bindRequestId(extra.requestId);
        }
        const result = await revived(args, extra);
        const recovery = result?._meta?.[MCP_RECOVERY_META];
        if (!t.paidHttp && attempt && recovery?.replayed === true && result?.isError !== true) {
          const proof = result?._meta?.["x402/payment-response"];
          if (proof?.success === true) {
            // The journal already verified and settled this credential. Report the
            // retained settlement as a replay and do not ask the facilitator again.
            attempt.credentialVerified({ offerDigest: attempt.binding?.issuedOfferDigest });
            const transaction = typeof proof.transaction === "string" ? proof.transaction : undefined;
            attempt.observeSettleOutcome({
              success: true,
              settlementReference: transaction,
              facilitatorSettlement: {
                transaction: transaction ?? null,
                network: typeof proof.network === "string" ? proof.network : null,
                amount: typeof proof.amount === "string" ? proof.amount : null,
                asset: typeof proof.asset === "string" ? proof.asset : null,
                payee: typeof proof.payee === "string" ? proof.payee : null,
              },
            });
            attempt.replayConfirmed();
          }
        } else if (!t.paidHttp && attempt && !isTypedPaymentRequiredResult(result) && result?.isError !== true) {
          attempt.maybeReplayConfirmed();
        }
        return exposeOfficialResult(result);
      }
      : async (args, extra) => exposeOfficialResult(await revived(args, extra));
    prepared.push({
      name: t.name,
      title: t.title,
      // Payment settlement can irreversibly change balances on a public network,
      // even when the handler only fetches or computes a result.
      annotations: {
        ...(t.title ? { title: t.title } : {}),
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
        ...(t.annotations || {}),
      },
      description: advertisedToolDescription(t),
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
      paymentMeta: createX402ToolMeta(accepts),
      inputRefusalMeta: t.inputRefusalMeta,
      guardedHttpInput: Boolean(t.paidHttp && t.inputRefusalMeta),
      operationIdentity: t.operationIdentity,
      recoveryProfile: nativeRecovery && !t.paidHttp ? recoveryProfile : null,
      handler,
      binding,
    });
  }
  for (const tool of freeTools) {
    prepared.push({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      extractionTrialOperation: tool.extractionTrialOperation,
      free: true,
      paymentMeta: { samedaydesk: { charged: false, paymentRequired: false } },
      handler: freeUnpaidHandler(tool),
      binding: null,
    });
  }
  if (nativeRecovery) {
    if (catalogByName.has(MCP_RECOVERY_TOOL)) throw new Error("native_recovery_tool_collision");
    const nativeTools = new Set(paidTools.filter(tool => !tool.paidHttp).map(tool => tool.name));
    catalogByName.set(MCP_RECOVERY_TOOL, { tool: MCP_RECOVERY_TOOL, free: true, binding: null });
    const title = "Recover Paid Result";
    prepared.push({
      name: MCP_RECOVERY_TOOL, free: true, title,
      // The journal can persist an already completed result during recovery.
      annotations: { title, readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      description: "Read the stored outcome of an earlier native paid call using its original input and credential. This call cannot execute or pay.",
      inputSchema: { name: z.string(), arguments: z.record(z.string(), z.any()) },
      paymentMeta: { samedaydesk: { charged: false, paymentRequired: false } },
      handler: async (args, extra) => {
        if (!nativeTools.has(args.name)) return { ...asToolResult({ ok: false, error: "recovery_tool_rejected", charged: false }), isError: true };
        return recoveryJournal.recoverMcpResult({ name: args.name, arguments: args.arguments,
          payment: extra?._meta?.[MCP_PAYMENT_META_KEY], scope: recoveryScope,
          context: extra?._meta?.["samedaydesk/recovery-call"] ?? null });
      },
      binding: null,
    });
  }

  const projection = projectMcpInventory(tools, { nativeRecovery: Boolean(nativeRecovery) });
  assertPreparedMatchesProjection(projection, prepared);
  return {
    prepared,
    projection,
    catalogByName,
    serverInfo,
    typedEnabled,
    typedLifecycle,
    onAppend,
    typedTelemetry,
    streamableHttpOptions,
    callerResultFeedbackKey,
    commerceDataDir,
    createFreePageChangeObserver,
    observeExtractionTrial,
  };
}

function operationMetaFor(tool) {
  const operationMeta = tool.operationIdentity
    ? { samedaydesk: { operation: tool.operationIdentity } }
    : {};
  if (tool.recoveryProfile) operationMeta.samedaydesk = {
    ...operationMeta.samedaydesk, recovery: tool.recoveryProfile,
  };
  return operationMeta;
}

async function loadModernSdk() {
  const [serverMod, nodeMod] = await Promise.all([
    import("@modelcontextprotocol/server"),
    import("@modelcontextprotocol/node"),
  ]);
  return {
    McpServer: serverMod.McpServer,
    fromJsonSchema: serverMod.fromJsonSchema,
    createMcpHandler: serverMod.createMcpHandler,
    isLegacyRequest: serverMod.isLegacyRequest,
    toNodeHandler: nodeMod.toNodeHandler,
    toWebRequest: nodeMod.toWebRequest,
  };
}

function compileModernCatalog(prepared, fromJsonSchema) {
  const looseInput = fromJsonSchema({ type: "object", properties: {}, additionalProperties: true });
  return prepared.map((tool) => ({
    tool,
    looseInput,
    input: merchantMcpStandardSchema(tool.inputSchema),
    output: tool.outputSchema ? merchantMcpStandardSchema(tool.outputSchema) : undefined,
  }));
}

function buildModernServer(sdk, serverInfo, compiled, seal) {
  const body = mcpHttpRequestAls.getStore()?.body;
  const server = new sdk.McpServer(serverInfo, MCP_SERVER_INPUT_LIMITS);
  for (const entry of compiled) {
    const tool = entry.tool;
    const guardedCall = tool.guardedHttpInput && body?.jsonrpc === "2.0"
      && body?.method === "tools/call" && body?.params?.name === tool.name;
    server.registerTool(tool.name, {
      title: tool.title,
      description: tool.description,
      inputSchema: guardedCall ? entry.looseInput : entry.input,
      ...(entry.output ? { outputSchema: entry.output } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      _meta: { ...tool.paymentMeta, ...operationMetaFor(tool), ...(tool.inputRefusalMeta || {}) },
    }, (args, ctx) => invokeModernTool(tool, args, ctx, seal));
  }
  return server;
}

async function invokeModernTool(tool, args, ctx, seal) {
  const extra = {
    _meta: ctx?.mcpReq?._meta,
    requestId: ctx?.mcpReq?.id,
  };
  const attempt = mcpTypedAttemptAls.getStore();
  const result = await tool.handler(args, extra);
  if (!attempt) return result;
  const message = { jsonrpc: "2.0", id: extra.requestId ?? null, result };
  let sealed = null;
  try {
    sealed = sealToolResultForSend(message, attempt, seal.callerResultFeedbackKey);
  } catch {
    sealed = null;
  }
  try {
    noteDeliveredApplicationError(attempt, result);
    if (sealed?.delivery) attempt.noteToolDelivery(sealed.delivery);
  } catch {
    // Delivery capture must not change the MCP response.
  }
  if (sealed?.reference) {
    noteEstablishedContinuation(
      seal.commerceDataDir,
      sealed.reference,
      sealed.attached === true ? "transmitted" : "not_transmitted",
    );
  }
  attempt.finalize({
    responseId: extra.requestId ?? null,
    kind: classifyOutboundKind(message),
  });
  return result;
}

export async function mountMcp(app, cfg = {}) {
  const preparedState = await prepareMerchantMcp(cfg);
  const {
    prepared,
    projection,
    catalogByName,
    serverInfo,
    typedEnabled,
    typedLifecycle,
    onAppend,
    typedTelemetry,
    streamableHttpOptions,
    callerResultFeedbackKey,
    commerceDataDir,
    createFreePageChangeObserver,
    observeExtractionTrial,
  } = preparedState;
  const modernProtocol = cfg.modernProtocol === true;
  let modernRuntime = null;
  if (modernProtocol) {
    const sdk = await loadModernSdk();
    const compiled = compileModernCatalog(prepared, sdk.fromJsonSchema);
    const seal = { callerResultFeedbackKey, commerceDataDir };
    const handler = sdk.createMcpHandler(
      () => {
        const product = buildModernServer(sdk, serverInfo, compiled, seal);
        // The SDK connects the underlying Server only after accepting the
        // modern protocol envelope. Observe its normal transport sends.
        const exchange = mcpFunnelAls.getStore();
        if (exchange) {
          const connect = product.server.connect;
          product.server.connect = function (transport) {
            observeFunnelSend(transport, exchange, MODERN_MCP_PROTOCOL);
            return connect.call(this, transport);
          };
        }
        return product;
      },
      { legacy: "reject" },
    );
    modernRuntime = {
      isLegacyRequest: sdk.isLegacyRequest,
      toWebRequest: sdk.toWebRequest,
      nodeHandler: sdk.toNodeHandler(handler),
    };
  }

  // A fresh MCP server per request (stateless mode requires server+transport per call).
  const makeServer = (requestBody) => {
    const server = new McpServer(serverInfo, MCP_SERVER_INPUT_LIMITS);
    const registrations = [];
    for (const t of prepared) {
      const operationMeta = t.operationIdentity
        ? { samedaydesk: { operation: t.operationIdentity } }
        : {};
      if (t.recoveryProfile) operationMeta.samedaydesk = {
        ...operationMeta.samedaydesk, recovery: t.recoveryProfile,
      };
      // This call's original ALS arguments go unchanged to the HTTP guard.
      // Let that guard produce static refusals rather than SDK/Zod value echoes.
      // Discovery and every other call retain their advertised input schema.
      const guardedCall = t.guardedHttpInput && requestBody?.jsonrpc === "2.0"
        && requestBody?.method === "tools/call" && requestBody?.params?.name === t.name;
      const registered = server.registerTool(t.name, {
        title: t.title,
        description: t.description,
        inputSchema: guardedCall ? z.object(t.inputSchema).passthrough().catch({}) : t.inputSchema,
        outputSchema: t.outputSchema,
        ...(t.annotations ? { annotations: t.annotations } : {}),
        _meta: { ...t.paymentMeta, ...operationMeta, ...(t.inputRefusalMeta || {}) },
      }, t.handler);
      registrations.push([t.name, registered]);
    }
    setLegacyMcpToolList(server, registrations);
    return server;
  };

  const transportOptions = {
    ...(streamableHttpOptions && typeof streamableHttpOptions === "object" ? streamableHttpOptions : {}),
    sessionIdGenerator: undefined,
  };

  // Authoritative raw JSON-RPC body limit. Over-limit is a JSON-RPC error, not Express 413.
  const mcpJsonParser = express.json({
    limit: MCP_JSON_RPC_MAX_BYTES,
    type: ["application/json", "application/*+json"],
  });
  function parseMcpJson(req, res, next) {
    mcpJsonParser(req, res, (error) => {
      if (!error) return next();
      res.set("Cache-Control", "no-store");
      if (error.type === "entity.parse.failed") {
        return res.status(400).json({ ok: false, error: "invalid_json", charged: false });
      }
      if (error.type === "entity.too.large") return res.status(200).json(mcpJsonRpcOverlimitBody());
      return next(error);
    });
  }

  // Announce coverage only after the free tool and transport have been prepared.
  let freePageChangeObserver = null;
  if (catalogByName.get("page_change")?.free === true && typeof createFreePageChangeObserver === "function") {
    try { freePageChangeObserver = createFreePageChangeObserver(); } catch { /* Optional measurement. */ }
  }
  app.post("/mcp", parseMcpJson, (req, res, next) => {
    enterMcpAttribution(req, res, next, async () => {
    let noteFreePageChange = null;
    if (isJsonRpcObject(req.body) && req.body.jsonrpc === "2.0"
      && Object.hasOwn(req.body, "id") && req.body?.method === "tools/call" && req.body?.params?.name === "page_change"
      && catalogByName.get("page_change")?.free === true && typeof freePageChangeObserver === "function") {
      try { noteFreePageChange = freePageChangeObserver(req, res); } catch { /* Optional measurement. */ }
    }
    // Schema failures never call begin(), so they do not become trial journal rows.
    let trialContext = null;
    if (isJsonRpcObject(req.body) && req.body.jsonrpc === "2.0" && req.body?.method === "tools/call"
      && typeof observeExtractionTrial === "function") {
      const selected = prepared.find((tool) => tool.name === req.body?.params?.name && tool.extractionTrialOperation);
      if (selected) {
        let noted = null;
        trialContext = {
          begin() {
            if (!noted) {
              try { noted = observeExtractionTrial(req, res, selected.extractionTrialOperation, "mcp") || (() => {}); }
              catch { noted = () => {}; }
            }
            return noted;
          },
        };
      }
    }
    injectPaymentSignatureHeader(req);
    let requestAttribution = null;
    let declaredSource = null;
    if (typedEnabled && typeof typedTelemetry?.attributionForRequest === "function") {
      try {
        requestAttribution = typedTelemetry.attributionForRequest(req);
      } catch {
        requestAttribution = null;
      }
    }
    if (typedEnabled && typeof typedTelemetry?.declaredSourceForRequest === "function") {
      try {
        const reduced = typedTelemetry.declaredSourceForRequest(req);
        declaredSource = typeof reduced === "string" ? reduced : null;
      } catch {
        declaredSource = null;
      }
    }
    let funnel = null;
    if (typeof cfg.observeFunnel === "function") {
      try {
        funnel = observeMcpExchange(req.body, catalogByName, isTypedPaymentRequiredResult);
        if (funnel) {
          const append = cfg.observeFunnel(req, requestAttribution);
          const record = (sent) => {
            try { append(funnel.finish({ status: res.statusCode, sent })); } catch { /* Observational only. */ }
          };
          res.once("finish", () => record(true));
          res.once("close", () => record(false));
        }
      } catch { funnel = null; }
    }
    const created = typedEnabled
      ? createTypedAttemptForBody(req.body, catalogByName, onAppend, requestAttribution, declaredSource)
      : { attempt: null };
    const unknownTool = unknownRegisteredToolError(req.body, catalogByName);
    if (unknownTool) {
      funnel?.observe(unknownTool);
      if (created.attempt) {
        created.attempt.finalize({
          responseId: Object.hasOwn(req.body, "id") ? req.body.id : null,
          kind: "transport_error",
        });
      }
      res.set("Cache-Control", "no-store");
      return res.status(200).json(unknownTool);
    }
    let useModern = false;
    if (modernRuntime) {
      const webRequest = await modernRuntime.toWebRequest(req, req.body);
      useModern = (await modernRuntime.isLegacyRequest(webRequest, req.body)) !== true;
    }
    const run = async () => {
      if (useModern) {
        try {
          await mcpFunnelAls.run(funnel, () => modernRuntime.nodeHandler(req, res, req.body));
        } catch (e) {
          created.attempt?.noteTransportError();
          if (!res.headersSent) {
            res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String(e?.message || e) }, id: null });
          }
        } finally {
          created.attempt?.finalize({
            responseId: isJsonRpcObject(req.body) && Object.hasOwn(req.body, "id") ? req.body.id : null,
            kind: "transport_error",
          });
        }
        return;
      }
      const server = makeServer(req.body);
      const transport = new StreamableHTTPServerTransport(transportOptions);
      if (funnel) {
        const requested = req.headers["mcp-protocol-version"] ?? DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
        // An SDK send is reached only after its legacy version admission.
        // Initialize overrides this with the actual negotiated result.
        observeFunnelSend(transport, funnel, SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : "unknown");
      }
      if (created.attempt) decorateTransportSend(transport, created.attempt, callerResultFeedbackKey, commerceDataDir);
      res.on("close", () => {
        try { transport.close(); } catch { /* noop */ }
        try { server.close?.(); } catch { /* noop */ }
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (e) {
        created.attempt?.noteTransportError();
        if (!res.headersSent) {
          res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String(e?.message || e) }, id: null });
        }
      }
    };
    const runWithTrial = () => mcpExtractionTrialAls.run(trialContext, run);
    if (created.attempt) {
      await mcpHttpRequestAls.run(req, () => mcpTypedAttemptAls.run(created.attempt, runWithTrial));
      return;
    }
    await mcpFreePageChangeAls.run(noteFreePageChange, () => mcpHttpRequestAls.run(req, runWithTrial));
    });
  });

  // Stateless server: no standalone GET (SSE) or DELETE (session teardown) support.
  const methodNotAllowed = (_req, res) =>
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless; POST JSON-RPC to /mcp." }, id: null });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  const mountResult = {
    toolCount: prepared.filter((tool) => tool.free !== true).length,
    freeToolCount: prepared.filter((tool) => tool.free === true).length,
    projection,
    modernProtocol: modernProtocol ? MODERN_MCP_PROTOCOL : false,
    catalog: Object.freeze(Object.fromEntries(
      [...catalogByName.entries()].map(([name, entry]) => [name, entry.binding]),
    )),
  };
  if (typedLifecycle) {
    const drain = async (method, options) => {
      const budget = Number(options?.timeoutMs);
      const deadline = Number.isFinite(budget) ? Date.now() + Math.max(0, budget) : null;
      const remaining = () => deadline === null ? undefined : Math.max(0, deadline - Date.now());
      await typedLifecycle[method](deadline === null ? options : { ...options, timeoutMs: remaining() });
      await drainMountedContinuation(commerceDataDir, { timeoutMs: remaining() });
      // Re-read both populations: typed work may finish while observations
      // drain, and an expired deadline never removes outstanding work.
      const typed = typedLifecycle.status();
      const observations = journalObservationStatus(commerceDataDir);
      return {
        ...typed,
        drained: typed.drained && observations.drained,
        pending: typed.pending + observations.pending,
      };
    };
    mountResult.typedTelemetryLifecycle = {
      flush: (options) => drain("flush", options),
      shutdown: (options) => drain("shutdown", options),
    };
  }
  return mountResult;
}

export function mcpCallArguments(fallback) {
  const request = mcpHttpRequestAls.getStore();
  const raw = request?.body?.params?.arguments;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  return fallback && typeof fallback === "object" && !Array.isArray(fallback) ? fallback : {};
}

export async function serveExplicitModernStdio(cfg = {}) {
  const preparedState = await prepareMerchantMcp(cfg);
  const sdk = await loadModernSdk();
  const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
  const compiled = compileModernCatalog(preparedState.prepared, sdk.fromJsonSchema);
  const seal = {
    callerResultFeedbackKey: preparedState.callerResultFeedbackKey,
    commerceDataDir: preparedState.commerceDataDir,
  };
  return serveStdio(() => buildModernServer(sdk, preparedState.serverInfo, compiled, seal));
}

export { mcpTypedAttemptAls, productSkuForTool, resourceForTool };
