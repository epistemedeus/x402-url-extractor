import { STATUS_CODES } from "node:http";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { PAYMENT_OFFER_PREFLIGHT_PATH } from "./payment-offer-preflight.mjs";

export const PAYMENT_QUOTE_HTTP1_LIMIT = 6500;

// Optional display text on payment offers. Discovery and the x402 legacy body
// keep the full descriptions. The resource URL and signed terms stay intact.
export const PAYMENT_QUOTE_DESCRIPTIONS = Object.freeze({
  [PAYMENT_OFFER_PREFLIGHT_PATH]: "Compare payment offers and response readiness for one HTTPS URL.",
  "/work/opportunity-preflight": "Evaluate an agent-work opportunity before committing.",
  "/distribution/agent-discoverability-audit": "Audit one public service across x402 and MPP catalogs.",
  "/commerce/settlement-proof": "Verify a Base USDC settlement against the chain receipt.",
  "/chain/solana-transaction-receipt": "Verify one Solana transaction against its chain receipt.",
  "/commerce/seller-integrity-audit": "Audit one seller route's x402 and MPP payment terms.",
  "/distribution/agent-surface-budget-audit": "Measure one public service's MCP and OpenAPI discovery budget.",
});
// Keep room for Node's automatic headers and the gateway ingress fields.
// The public discovery probe observed 142 bytes added by the edge alone.
const HTTP1_AUTOMATIC_AND_EDGE_HEADER_ALLOWANCE = 256;
const PAYMENT_REQUIRED = "Payment-Required";

function fitsHttp1Quote(res) {
  let bytes = Buffer.byteLength(`HTTP/1.1 402 ${res.statusMessage || STATUS_CODES[402]}\r\n\r\n`)
    + HTTP1_AUTOMATIC_AND_EDGE_HEADER_ALLOWANCE;
  for (const [name, value] of Object.entries(res.getHeaders())) {
    for (const field of Array.isArray(value) ? value : [value]) {
      bytes += Buffer.byteLength(`${name}: ${field}\r\n`);
    }
  }
  return bytes < PAYMENT_QUOTE_HTTP1_LIMIT;
}

function omitSchemaDescriptions(schema) {
  if (!schema || typeof schema !== "object") return schema;
  const { description, ...rest } = schema;
  for (const key of ["properties", "$defs", "patternProperties"]) {
    if (rest[key]) rest[key] = Object.fromEntries(Object.entries(rest[key]).map(
      ([name, child]) => [name, omitSchemaDescriptions(child)],
    ));
  }
  for (const key of ["items", "additionalProperties"]) {
    if (rest[key]) rest[key] = omitSchemaDescriptions(rest[key]);
  }
  return rest;
}

const SELLER_INTEGRITY_AUDIT_PATH = "/commerce/seller-integrity-audit";
const QUERY_METHODS = new Set(["GET", "HEAD", "DELETE"]);

function conciseQueryField(source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return { type: "string" };
  const field = { type: typeof source.type === "string" ? source.type : "string" };
  if (typeof source.format === "string") field.format = source.format;
  if (typeof source.pattern === "string") field.pattern = source.pattern;
  return field;
}

// Header-only projection. The JSON body keeps the full Bazaar declaration.
function compactSellerIntegrityBazaar(bazaar) {
  const input = bazaar?.info?.input;
  const query = input?.queryParams;
  if (!input || typeof input !== "object" || Array.isArray(input) || input.type !== "http") return null;
  if (!query || typeof query !== "object" || Array.isArray(query)) return null;
  if (typeof query.origin !== "string" || query.origin.length === 0) return null;
  if (typeof query.route !== "string" || query.route.length === 0) return null;
  const method = QUERY_METHODS.has(input.method) ? input.method : undefined;
  const querySchema = bazaar.schema?.properties?.input?.properties?.queryParams?.properties;
  return {
    info: {
      input: {
        type: "http",
        ...(method ? { method } : {}),
        queryParams: { origin: query.origin, route: query.route },
      },
      output: { type: "json" },
    },
    schema: {
      type: "object",
      properties: {
        input: {
          type: "object",
          properties: {
            queryParams: {
              type: "object",
              properties: {
                origin: conciseQueryField(querySchema?.origin),
                route: conciseQueryField(querySchema?.route),
              },
              required: ["origin", "route"],
            },
          },
          required: ["queryParams"],
        },
        output: {
          type: "object",
          properties: { type: { type: "string" } },
          required: ["type"],
        },
      },
      required: ["input", "output"],
    },
  };
}

function preserveDiscoveryInBody(chunk, encoding, quote) {
  if (typeof chunk !== "string" && !Buffer.isBuffer(chunk)) return;
  try {
    const body = JSON.parse(Buffer.isBuffer(chunk) ? chunk.toString(encoding) : chunk);
    if (!body || typeof body !== "object" || Array.isArray(body) || body.extensions?.bazaar) return;
    return JSON.stringify({
      ...body,
      resource: body.resource ?? quote.resource,
      extensions: { ...body.extensions, bazaar: quote.extensions.bazaar },
    });
  } catch {
    // A non-JSON paywall has no extension body. Its normal discovery URL remains available.
  }
}

function replyWithJson(res, send, body, callback) {
  res.removeHeader("ETag");
  res.removeHeader("Content-Length");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  return send.call(res, body, "utf8", callback);
}

// Runs at the end of the shared HTTP response path, after CORS, MPP and
// route-owned fields are set. Keep all payment and receipt fields in the
// standard x402 header. The full Bazaar contract stays in JSON. When the
// seller integrity audit quote cannot fit that contract, the header keeps
// a compact origin and route schema instead of dropping Bazaar.
export function capPaymentQuoteEnvelope(req, res, next) {
  const send = res.end;
  const setHeader = res.setHeader;
  res.end = function endPaymentQuote(chunk, encoding, callback) {
    if (this.statusCode !== 402 || this.headersSent || fitsHttp1Quote(this)) {
      return send.apply(this, arguments);
    }
    const done = [callback, encoding, chunk].find(value => typeof value === "function");
    const encoded = this.getHeader(PAYMENT_REQUIRED);
    let quote;
    try {
      if (typeof encoded === "string") quote = decodePaymentRequiredHeader(encoded);
    } catch {
      // An unreadable oversized quote follows the same unavailable response.
    }
    const { bazaar, ...paymentExtensions } = quote?.extensions ?? {};
    if (bazaar) {
      const path = req.path.toLowerCase().replace(/\/+$/, "");
      const description = PAYMENT_QUOTE_DESCRIPTIONS[path];
      const projected = {
        ...quote,
        resource: description ? { ...quote.resource, description } : quote.resource,
        extensions: { ...paymentExtensions, bazaar: { ...bazaar, schema: omitSchemaDescriptions(bazaar.schema) } },
      };
      // Use the header setter before route adapters patch it to enrich terms.
      setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader(projected));
      if (!fitsHttp1Quote(this) && path === SELLER_INTEGRITY_AUDIT_PATH) {
        const compact = compactSellerIntegrityBazaar(bazaar);
        if (compact) {
          setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader({
            ...projected,
            extensions: { ...paymentExtensions, bazaar: compact },
          }));
        }
      }
      if (!fitsHttp1Quote(this)) {
        setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader({ ...projected, extensions: paymentExtensions }));
      }
      if (fitsHttp1Quote(this)) {
        const replacement = preserveDiscoveryInBody(chunk, typeof encoding === "string" ? encoding : "utf8", quote);
        return replacement === undefined ? send.apply(this, arguments) : replyWithJson(this, send, replacement, done);
      }
    }
    // Never issue a challenge whose required terms cannot fit. Preserve every
    // required field on payable responses instead of trimming signed data.
    this.statusCode = 503;
    this.statusMessage = STATUS_CODES[503];
    this.removeHeader(PAYMENT_REQUIRED);
    this.removeHeader("WWW-Authenticate");
    this.setHeader("Cache-Control", "no-store");
    this.setHeader("Content-Type", "application/problem+json");
    return replyWithJson(this, send, JSON.stringify({
      type: "about:blank", title: "Payment offer unavailable", status: 503,
      code: "payment_offer_header_budget", charged: false,
    }), done);
  };
  next();
}
