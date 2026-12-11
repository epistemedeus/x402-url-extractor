// Stateless 3-tool MCP at POST /mcp/compact.
// search_endpoints, describe_endpoint, and call_endpoint.
// call_endpoint dispatches only to allowlisted routes on this process.
// It does not follow redirects, call arbitrary hosts, or sign or spend funds.

import { request as requestHttp } from "node:http";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import {
  CREDIT_PACK_CALLS,
  CREDIT_PACK_PATH,
  CREDIT_USAGE_HEADER,
  ENRICH_BUYER_DESCRIPTION,
  EXTRACT_BUYER_DESCRIPTION,
  READ_BUYER_DESCRIPTION,
} from "./bazaar-buyer-copy.mjs";
import { MCP_JSON_RPC_MAX_BYTES, mcpJsonRpcOverlimitBody } from "./mcp-json-rpc-limit.mjs";
import { MCP_SERVER_INPUT_LIMITS } from "./mcp-tool-input-ceiling.mjs";
import { asMerchantZodObject, merchantWireDescriptor, setLegacyMcpToolList } from "./mcp-zod4-wire.mjs";
import { SERVICE_VERSION } from "./service-version.mjs";

export const COMPACT_MCP_PATH = "/mcp/compact";
export const COMPACT_MCP_PUBLIC_URL = "https://agents.samedaydesk.com/mcp/compact";
export const COMPACT_TOOL_NAMES = Object.freeze([
  "search_endpoints",
  "describe_endpoint",
  "call_endpoint",
]);
export const COMPACT_CREDIT_HEADER = "X-Credits-Token";

const SERVER_NAME = "x402-mcp-3tool";
const RESPONSE_MAX_BYTES = 2_000_000;
const DISPATCH_TIMEOUT_MS = 20_000;
const GENERAL_QUERIES = new Set([
  "", "*", "all", "any", "endpoint", "endpoints", "tool", "tools", "job", "jobs",
  "catalog", "openapi", "gateway", "api", "search", "price", "prices", "usdc",
  "x402", "samedaydesk", "agent", "agents",
]);

const SEARCH_DESCRIPTION = "Search this gateway's OpenAPI catalog. An empty or general query lists read (/try/read and /read at the live USDC price), extract (/try/extract and /extract), and enrich (/enrich) first, then the $5 pack of 100 calls at /credits/pack-100.";
const DESCRIBE_DESCRIPTION = "Describe one gateway endpoint by endpoint_id or path. Returns the HTTP method, parameters, input schema, live USDC price in dollars and atomic units, the keyless /try path when one exists, and the $5 pack URL.";
const CALL_DESCRIPTION = "Call one allowlisted route on this gateway. Keyless /try/read, /try/extract, /health, /openapi.json, and /.well-known paths return JSON. Paid /read and /extract forward a caller X-Credit-Token or X-Credits-Token. Unpaid /read, /extract, and /enrich return the HTTP 402 quote and the $5 pack URL. This tool does not accept arbitrary URLs, follow redirects, or sign or spend funds.";
const INSTRUCTIONS = "Three tools: search_endpoints, describe_endpoint, and call_endpoint. Search lists read, extract, and enrich with live USDC prices, keyless /try routes, and the $5 pack. call_endpoint dispatches only to allowlisted routes on this gateway. It does not follow redirects, call arbitrary URLs, or sign or spend funds.";

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const CALL_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

function assertPlain(text) {
  if (text.includes("\u2014") || text.includes("\u2013")) {
    throw new Error("compact MCP copy contains a non-ASCII dash");
  }
}
for (const text of [SEARCH_DESCRIPTION, DESCRIBE_DESCRIPTION, CALL_DESCRIPTION, INSTRUCTIONS]) assertPlain(text);

export function isCompactMcpPath(pathname) {
  const path = String(pathname || "").split("?")[0].replace(/\/+$/, "") || "/";
  return path === COMPACT_MCP_PATH;
}

function atomicAmount(value, label) {
  const atomic = String(value ?? "");
  if (!/^[1-9][0-9]*$/.test(atomic)) throw new Error(`compact MCP ${label} price is not atomic USDC`);
  return atomic;
}

function flagshipDefinitions(prices, packUrl) {
  return [
    {
      id: "read",
      method: "GET",
      path: "/read",
      tryPath: "/try/read",
      priceUsd: prices.read.usd,
      amountAtomicUsdc: atomicAmount(prices.read.atomic, "read"),
      description: READ_BUYER_DESCRIPTION,
      tags: ["read", "markdown", "page", "web"],
      parameters: [
        { name: "url", in: "query", required: true, schema: { type: "string" }, description: "Public HTTP or HTTPS page URL." },
      ],
    },
    {
      id: "extract",
      method: "GET",
      path: "/extract",
      tryPath: "/try/extract",
      priceUsd: prices.extract.usd,
      amountAtomicUsdc: atomicAmount(prices.extract.atomic, "extract"),
      description: EXTRACT_BUYER_DESCRIPTION,
      tags: ["extract", "json-ld", "page", "web"],
      parameters: [
        { name: "url", in: "query", required: true, schema: { type: "string" }, description: "Public HTTP or HTTPS page URL." },
        { name: "textExcerptLimitChars", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 40000 }, description: "Optional excerpt length. Invalid values are rejected before payment." },
      ],
    },
    {
      id: "enrich",
      method: "GET",
      path: "/enrich",
      tryPath: null,
      priceUsd: prices.enrich.usd,
      amountAtomicUsdc: atomicAmount(prices.enrich.atomic, "enrich"),
      description: ENRICH_BUYER_DESCRIPTION,
      tags: ["enrich", "company", "domain"],
      parameters: [
        { name: "domain", in: "query", required: true, schema: { type: "string" }, description: "Public company domain, for example stripe.com." },
      ],
    },
    {
      id: "credits_pack_100",
      method: "GET",
      path: CREDIT_PACK_PATH,
      tryPath: null,
      priceUsd: prices.pack.usd,
      amountAtomicUsdc: atomicAmount(prices.pack.atomic, "pack"),
      calls: CREDIT_PACK_CALLS,
      url: packUrl,
      description: `100 page reads or structured extracts for $5 USDC. Redeem on /read and /extract with ${CREDIT_USAGE_HEADER}.`,
      tags: ["credits", "pack", "prepaid"],
      parameters: [
        { name: "sku", in: "query", required: false, schema: { type: "string", const: "credits_pack_100" }, description: "Optional SKU check. Omit it or send credits_pack_100." },
      ],
    },
  ];
}

function searchView(entry) {
  return {
    id: entry.id,
    method: entry.method,
    path: entry.path,
    ...(entry.tryPath ? { tryPath: entry.tryPath, tryMethod: "GET" } : { tryPath: null }),
    priceUsd: entry.priceUsd,
    amountAtomicUsdc: entry.amountAtomicUsdc,
    ...(entry.calls ? { calls: entry.calls } : {}),
    ...(entry.url ? { url: entry.url } : {}),
    description: entry.description,
  };
}

export function isGeneralCatalogQuery(query) {
  const text = String(query ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (GENERAL_QUERIES.has(text)) return true;
  return /^(show|list|find|search)? ?(all|the)? ?(endpoints|tools|jobs|prices|apis?)?$/.test(text);
}

function entryMatches(entry, query) {
  const haystack = [entry.id, entry.path, entry.tryPath, entry.description, ...(entry.tags || [])]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}

function schemaFromParameters(parameters) {
  const properties = {};
  const required = [];
  for (const parameter of parameters || []) {
    if (!parameter || parameter.in !== "query" || typeof parameter.name !== "string") continue;
    properties[parameter.name] = parameter.schema || { type: "string" };
    if (parameter.required) required.push(parameter.name);
  }
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

function parametersFromOpenApi(document, path) {
  const item = document?.paths?.[path];
  const operation = item?.get;
  if (!operation || !Array.isArray(operation.parameters)) return null;
  const parameters = operation.parameters
    .filter((parameter) => parameter && typeof parameter.name === "string")
    .map((parameter) => ({
      name: parameter.name,
      in: parameter.in || "query",
      required: parameter.required === true,
      ...(parameter.description ? { description: String(parameter.description).slice(0, 400) } : {}),
      schema: parameter.schema && typeof parameter.schema === "object" ? parameter.schema : { type: "string" },
    }));
  return parameters.length ? parameters : null;
}

function extraOpenApiMatches(document, query, seen) {
  if (!document?.paths) return [];
  const matches = [];
  for (const [path, item] of Object.entries(document.paths)) {
    if (seen.has(path) || !item?.get) continue;
    const operation = item.get;
    const haystack = [path, operation.operationId, operation.summary, operation.description]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(query)) continue;
    matches.push({
      id: String(operation.operationId || path),
      method: "GET",
      path,
      tryPath: null,
      description: String(operation.summary || operation.description || path).slice(0, 240),
    });
    if (matches.length >= 5) break;
  }
  return matches;
}

export function classifyCompactPath(raw) {
  if (typeof raw !== "string") return { error: "path_not_allowed" };
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return { error: "path_not_allowed" };
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return { error: "path_not_allowed" };
  if (/[\\%@?#\0\r\n]/.test(trimmed) || trimmed.includes("%")) return { error: "path_not_allowed" };
  const path = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
  if (path.split("/").some((part) => part === "." || part === "..")) return { error: "path_not_allowed" };
  if (path === "/health") return { kind: "keyless", path: "/health", requestPath: "/healthz" };
  if (path === "/healthz" || path === "/openapi.json" || path === "/try/read" || path === "/try/extract") {
    return { kind: "keyless", path, requestPath: path };
  }
  if (path === "/read" || path === "/extract" || path === "/enrich") {
    return { kind: "paid", path, requestPath: path };
  }
  if (path.startsWith("/.well-known/") && /^\/\.well-known\/[A-Za-z0-9._~/-]+$/.test(path) && !path.includes("//")) {
    return { kind: "keyless", path, requestPath: path };
  }
  return { error: "path_not_allowed" };
}

const ENDPOINT_PATHS = Object.freeze({
  read: "/read",
  extract: "/extract",
  enrich: "/enrich",
  try_read: "/try/read",
  "try-read": "/try/read",
  try_extract: "/try/extract",
  "try-extract": "/try/extract",
  health: "/health",
  healthz: "/healthz",
  openapi: "/openapi.json",
  credits_pack_100: CREDIT_PACK_PATH,
});

export function pathForEndpointId(endpointId) {
  if (typeof endpointId !== "string") return null;
  const key = endpointId.trim().toLowerCase();
  return ENDPOINT_PATHS[key] || (key.startsWith("/") ? key : null);
}

export function safeCreditToken(value) {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token || token.length > 4096 || /[\r\n\0]/.test(token)) return null;
  return token;
}

export function compactDispatchHeaders({ creditsToken = null, forwardCredit = false } = {}) {
  const headers = { accept: "application/json" };
  const token = safeCreditToken(creditsToken);
  if (token && forwardCredit) headers["x-credit-token"] = token;
  return headers;
}

function toolText(body, isError) {
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    ...(isError ? { isError: true } : {}),
  };
}

function assertLoopback(origin) {
  const url = new URL(origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("compact MCP dispatch requires http://127.0.0.1");
  }
  if (url.username || url.password || (url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("compact MCP dispatch requires a bare loopback origin");
  }
  return url;
}

function dispatchLoopback(origin, requestPath, headers) {
  const target = new URL(requestPath, origin);
  if (target.origin !== origin || target.username || target.password) {
    return Promise.resolve({ error: "path_not_allowed" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = requestHttp(target, {
        method: "GET",
        headers: { ...headers, host: target.host, "x-samedaydesk-referral-hop": "1" },
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      }, (response) => {
        const chunks = [];
        let bytes = 0;
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > RESPONSE_MAX_BYTES) {
            response.destroy();
            finish({ error: "response_too_large", status: response.statusCode });
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          finish({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
        response.on("error", () => finish({ error: "dispatch_failed" }));
      });
    } catch {
      finish({ error: "dispatch_failed" });
      return;
    }
    req.on("error", () => finish({ error: "dispatch_failed" }));
    req.end();
  });
}

function decodeQuote(header) {
  if (typeof header !== "string" || header.length === 0 || header.length > 8192) return null;
  try {
    const value = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function parseResponseBody(buffer, contentType) {
  const text = buffer.toString("utf8");
  const type = String(contentType || "");
  if (type.includes("json") || text.startsWith("{") || text.startsWith("[")) {
    try { return JSON.parse(text); } catch { /* fall through */ }
  }
  return { raw: text.slice(0, 2000) };
}

function quoteAmount(quote) {
  const amount = quote?.accepts?.[0]?.amount;
  if (typeof amount === "string" && /^[0-9]+$/.test(amount)) return amount;
  if (typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0) return String(amount);
  return null;
}

function queryFor(route, args) {
  const params = new URLSearchParams();
  const pageRoutes = new Set(["/read", "/try/read", "/extract", "/try/extract"]);
  if (pageRoutes.has(route.requestPath) || pageRoutes.has(route.path)) {
    if (args.url !== undefined) {
      if (typeof args.url !== "string" || args.url.length === 0 || args.url.length > 2048 || /[\r\n\0]/.test(args.url)) {
        return { error: "invalid_arguments" };
      }
      params.set("url", args.url);
    }
    const excerptRoute = route.path === "/extract" || route.path === "/try/extract" || route.requestPath === "/extract" || route.requestPath === "/try/extract";
    if (excerptRoute && args.textExcerptLimitChars !== undefined) {
      const limit = String(args.textExcerptLimitChars);
      if (!/^[1-9][0-9]{0,4}$/.test(limit) || Number(limit) > 40000) return { error: "invalid_arguments" };
      params.set("textExcerptLimitChars", limit);
    }
  } else if (route.path === "/enrich" || route.requestPath === "/enrich") {
    if (args.domain !== undefined) {
      if (typeof args.domain !== "string" || args.domain.length === 0 || args.domain.length > 253 || /[\r\n\0/?#]/.test(args.domain)) {
        return { error: "invalid_arguments" };
      }
      params.set("domain", args.domain);
    }
  } else if (args.url !== undefined || args.domain !== undefined || args.textExcerptLimitChars !== undefined) {
    return { error: "invalid_arguments" };
  }
  const query = params.toString();
  return { requestPath: query ? `${route.requestPath}?${query}` : route.requestPath };
}

function paidPrice(flagships, path) {
  return flagships.find((entry) => entry.path === path) || null;
}

function refusal(error, extra = {}) {
  return toolText({
    ok: false,
    error,
    charged: false,
    serverSigned: false,
    serverSpentFunds: false,
    ...extra,
  }, true);
}

export function mountCompactMcp(app, {
  loopbackOrigin,
  packUrl,
  prices,
  openapiDocument = null,
} = {}) {
  if (!packUrl || typeof packUrl !== "string" || !packUrl.startsWith("https://")) {
    throw new Error("compact MCP requires an https pack URL");
  }
  const origin = assertLoopback(loopbackOrigin);
  const flagships = flagshipDefinitions(prices, packUrl);
  let openApiCache;
  function openApi() {
    if (openApiCache !== undefined) return openApiCache;
    try {
      openApiCache = typeof openapiDocument === "function" ? openapiDocument() : null;
    } catch {
      openApiCache = null;
    }
    return openApiCache;
  }

  function searchEndpoints(args) {
    const queryText = typeof args?.query === "string" ? args.query : "";
    const general = isGeneralCatalogQuery(queryText);
    if (general) {
      return {
        query: queryText.trim(),
        general: true,
        endpoints: flagships.map(searchView),
      };
    }
    const needle = queryText.trim().toLowerCase();
    const matched = flagships.filter((entry) => entryMatches(entry, needle));
    const seen = new Set(matched.map((entry) => entry.path));
    const extras = extraOpenApiMatches(openApi(), needle, seen);
    return {
      query: queryText.trim(),
      general: false,
      endpoints: [...matched.map(searchView), ...extras],
    };
  }

  function describeEndpoint(args) {
    const rawId = typeof args?.endpoint_id === "string" ? args.endpoint_id.trim() : "";
    const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
    if (!rawId && !rawPath) return { error: "endpoint_required" };
    const idPath = rawId ? pathForEndpointId(rawId) : null;
    if (rawId && !idPath) return { error: "unknown_endpoint" };
    if (rawId && rawPath && idPath !== rawPath.replace(/\/+$/, "")) return { error: "endpoint_mismatch" };
    const path = (rawPath || idPath || "").replace(/\/+$/, "") || "/";
    const flagship = flagships.find((entry) => entry.path === path || entry.tryPath === path);
    const tryRead = path === "/try/read";
    const tryExtract = path === "/try/extract";
    const subject = tryRead ? flagships[0] : tryExtract ? flagships[1] : flagship;
    if (!subject && path !== "/health" && path !== "/healthz" && path !== "/openapi.json" && !path.startsWith("/.well-known/")) {
      const parameters = parametersFromOpenApi(openApi(), path);
      if (!parameters) return { error: "unknown_endpoint" };
      return {
        id: path,
        method: "GET",
        path,
        parameters,
        schema: schemaFromParameters(parameters),
        creditPackUrl: packUrl,
      };
    }
    if (path === "/health" || path === "/healthz" || path === "/openapi.json" || path.startsWith("/.well-known/")) {
      return {
        id: path === "/health" || path === "/healthz" ? "health" : path === "/openapi.json" ? "openapi" : path,
        method: "GET",
        path,
        charged: false,
        paymentRequired: false,
        parameters: [],
        schema: { type: "object", properties: {} },
        creditPackUrl: packUrl,
      };
    }
    const describedPath = tryRead || tryExtract ? path : subject.path;
    const parameters = parametersFromOpenApi(openApi(), describedPath) || subject.parameters;
    const body = {
      id: tryRead ? "try_read" : tryExtract ? "try_extract" : subject.id,
      method: "GET",
      path: describedPath,
      parameters,
      schema: schemaFromParameters(parameters),
      creditPackUrl: packUrl,
    };
    if (tryRead || tryExtract) {
      body.charged = false;
      body.paymentRequired = false;
      body.paidEquivalent = {
        id: subject.id,
        method: subject.method,
        path: subject.path,
        priceUsd: subject.priceUsd,
        amountAtomicUsdc: subject.amountAtomicUsdc,
      };
      return body;
    }
    body.priceUsd = subject.priceUsd;
    body.amountAtomicUsdc = subject.amountAtomicUsdc;
    if (subject.calls) body.calls = subject.calls;
    if (subject.url) body.url = subject.url;
    body.try = subject.tryPath
      ? { method: "GET", path: subject.tryPath, charged: false, paymentRequired: false }
      : null;
    return body;
  }

  async function callEndpoint(args, request) {
    const rawId = typeof args?.endpoint_id === "string" ? args.endpoint_id.trim() : "";
    const idPath = rawId ? pathForEndpointId(rawId) : null;
    if (rawId && !idPath) return refusal("path_not_allowed", { endpoint_id: rawId });
    const rawPath = typeof args?.path === "string" && args.path.trim() ? args.path : idPath;
    if (!rawPath) return refusal("path_not_allowed");
    if (rawId && idPath && typeof args?.path === "string" && args.path.trim() && args.path.trim().replace(/\/+$/, "") !== idPath) {
      return refusal("endpoint_mismatch", { path: args.path, endpoint_id: rawId });
    }
    const route = classifyCompactPath(typeof args?.path === "string" && args.path.trim() ? args.path : idPath);
    if (route.error) return refusal(route.error, { path: String(rawPath).slice(0, 180) });
    const built = queryFor(route, args || {});
    if (built.error) return refusal(built.error, { path: route.path });
    const supplied = args?.credits_token ?? request?.get?.(COMPACT_CREDIT_HEADER) ?? request?.get?.(CREDIT_USAGE_HEADER);
    let token = null;
    if (supplied !== undefined && supplied !== null && supplied !== "") {
      token = safeCreditToken(supplied);
      if (!token) return refusal("invalid_credits_token", { path: route.path });
    }
    const forwardCredit = token && (route.requestPath === "/read" || route.requestPath === "/extract");
    const headers = compactDispatchHeaders({ creditsToken: token, forwardCredit: Boolean(forwardCredit) });
    const dispatched = await dispatchLoopback(origin.origin, built.requestPath, headers);
    if (dispatched.error) {
      return refusal(dispatched.error, {
        path: route.path,
        ...(Number.isInteger(dispatched.status) ? { status: dispatched.status } : {}),
      });
    }
    if (dispatched.status >= 300 && dispatched.status < 400) {
      return refusal("redirect_not_followed", { path: route.path, status: dispatched.status });
    }
    const payload = parseResponseBody(dispatched.body || Buffer.alloc(0), dispatched.headers?.["content-type"]);
    const quote = decodeQuote(dispatched.headers?.["payment-required"]);
    if (dispatched.status === 402 && quote) request?.agentReferral?.observeResponse({
      statusCode: dispatched.status,
      getHeader: name => dispatched.headers[name],
    });
    const catalog = paidPrice(flagships, route.requestPath);
    const amountAtomicUsdc = quoteAmount(quote) || catalog?.amountAtomicUsdc || null;
    const failed = dispatched.status !== 200;
    return toolText({
      ok: dispatched.status === 200,
      status: dispatched.status,
      method: "GET",
      path: route.path,
      charged: payload?.charged === true,
      serverSigned: false,
      serverSpentFunds: false,
      ...(amountAtomicUsdc && (dispatched.status === 402 || catalog) ? {
        priceUsd: catalog?.priceUsd || null,
        amountAtomicUsdc,
      } : {}),
      ...(dispatched.status === 402 ? { upgradePackUrl: packUrl, creditPackUrl: packUrl, quote } : {}),
      body: payload,
    }, failed);
  }

  const searchSchema = {
    query: z.string().max(200).optional().describe("Empty or a general query lists read, extract, and enrich first, then the $5 pack."),
  };
  const describeSchema = {
    endpoint_id: z.string().max(80).optional().describe("Endpoint id such as read, extract, enrich, try_read, try_extract, or credits_pack_100."),
    path: z.string().max(180).optional().describe("Root-relative path such as /enrich or /try/read."),
  };
  const callSchema = {
    endpoint_id: z.string().max(80).optional().describe("Allowlisted id such as read, try_read, extract, try_extract, enrich, or health."),
    path: z.string().max(180).optional().describe("Allowlisted root-relative path. Absolute URLs are rejected."),
    url: z.string().max(2048).optional().describe("Public page URL for /read, /extract, /try/read, or /try/extract."),
    domain: z.string().max(253).optional().describe("Company domain for /enrich."),
    textExcerptLimitChars: z.string().max(8).optional().describe("Optional excerpt limit for an extract route."),
    credits_token: z.string().max(4096).optional().describe("Caller prepaid token. Forwarded as X-Credit-Token only to /read and /extract. This server never signs or spends."),
  };
  for (const schema of [searchSchema, describeSchema, callSchema]) {
    merchantWireDescriptor(asMerchantZodObject(schema));
  }

  const tools = [
    {
      name: "search_endpoints",
      title: "Search endpoints",
      description: SEARCH_DESCRIPTION,
      inputSchema: searchSchema,
      annotations: READ_ONLY,
      handler: async (args) => toolText(searchEndpoints(args), false),
    },
    {
      name: "describe_endpoint",
      title: "Describe endpoint",
      description: DESCRIBE_DESCRIPTION,
      inputSchema: describeSchema,
      annotations: READ_ONLY,
      handler: async (args) => {
        const body = describeEndpoint(args);
        return toolText(body, Boolean(body.error));
      },
    },
    {
      name: "call_endpoint",
      title: "Call endpoint",
      description: CALL_DESCRIPTION,
      inputSchema: callSchema,
      annotations: CALL_ANNOTATIONS,
      handler: async (args, extra) => callEndpoint(args, extra?.request),
    },
  ];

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

  app.post(COMPACT_MCP_PATH, parseMcpJson, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const server = new McpServer({ name: SERVER_NAME, version: SERVICE_VERSION }, {
      instructions: INSTRUCTIONS,
      ...MCP_SERVER_INPUT_LIMITS,
    });
    const registrations = [];
    for (const tool of tools) {
      const registered = server.registerTool(tool.name, {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
        _meta: {
          samedaydesk: { charged: false, paymentRequired: false, serverSigned: false, serverSpentFunds: false },
        },
      }, (args) => tool.handler(args, { request: req }));
      registrations.push([tool.name, registered]);
    }
    setLegacyMcpToolList(server, registrations);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "compact mcp failed" },
          id: null,
        });
      }
      transport.close().catch(() => {});
      server.close().catch(() => {});
    }
  });

  const methodNotAllowed = (_req, res) => {
    res.set("Allow", "POST");
    res.set("Cache-Control", "no-store");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: `Method not allowed: this MCP server is stateless; POST JSON-RPC to ${COMPACT_MCP_PATH}.`,
      },
      id: null,
    });
  };
  app.get(COMPACT_MCP_PATH, methodNotAllowed);
  app.delete(COMPACT_MCP_PATH, methodNotAllowed);

  return {
    path: COMPACT_MCP_PATH,
    toolCount: tools.length,
    tools: COMPACT_TOOL_NAMES,
  };
}
