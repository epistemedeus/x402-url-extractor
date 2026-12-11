import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { PaymentPayloadV2Schema, PaymentRequiredV2Schema } from "@x402/core/schemas";
import { x402HTTPResourceServer, x402ResourceServer } from "@x402/core/server";
import { isDeepStrictEqual } from "node:util";
import { getDiscoveryQuoteOutput } from "./discovery-contract.mjs";
import { compactQuoteBazaar, hasRequiredQuoteDescription } from "./payment-quote-envelope.mjs";
import { gatewayQuoteHelp, recordGatewayHttpRefusal } from "./caller-errors/gateway.mjs";

const UNPAID_ERROR = "Payment required";

function decodePaymentRequired(value) {
  if (typeof value !== "string" || !value || value.length > 131_072) return null;
  try {
    const decoded = decodePaymentRequiredHeader(value);
    return PaymentRequiredV2Schema.safeParse(decoded).success ? decoded : null;
  } catch {
    return null;
  }
}

function legacyInputFields(discovery, schema) {
  const input = discovery?.input;
  const inputSchema = schema?.properties?.input?.properties;
  if (!input || typeof input !== "object" || !inputSchema || typeof inputSchema !== "object") {
    return input;
  }

  const projectFields = (container, examples) => {
    if (!container || typeof container !== "object" || !container.properties || typeof container.properties !== "object") {
      return null;
    }
    const required = new Set(Array.isArray(container.required) ? container.required : []);
    return Object.fromEntries(Object.entries(container.properties).map(([name, definition]) => {
      const source = definition && typeof definition === "object" ? definition : {};
      const example = examples && typeof examples === "object" ? examples[name] : undefined;
      const field = {
        ...(typeof source.type === "string" ? { type: source.type } : {}),
        ...(typeof source.description === "string" ? { description: source.description } : {}),
        ...(Array.isArray(source.enum) ? { enum: structuredClone(source.enum) } : {}),
        ...(source.items && typeof source.items === "object" ? { items: structuredClone(source.items) } : {}),
        ...(["string", "number", "boolean"].includes(typeof source.default) ? { default: source.default } : {}),
      };
      return [name, {
        ...field,
        required: required.has(name),
        ...(["string", "number", "boolean"].includes(typeof example) ? { default: example } : {}),
      }];
    }));
  };

  const bodyFields = projectFields(inputSchema.body, input.body);
  const queryParams = projectFields(inputSchema.queryParams, input.queryParams);
  return {
    ...structuredClone(input),
    ...(bodyFields ? { bodyFields } : {}),
    ...(queryParams ? { queryParams } : {}),
  };
}

export function buildLegacyCompatiblePaymentRequired(value) {
  const decoded = decodePaymentRequired(value);
  return decoded ? legacyPaymentRequired(decoded) : null;
}

function legacyPaymentRequired(decoded) {
  const { resource } = decoded;
  const discovery = decoded.extensions?.bazaar?.info;
  const outputSchema = discovery && typeof discovery === "object"
    ? {
        ...structuredClone(discovery),
        input: legacyInputFields(discovery, decoded.extensions?.bazaar?.schema),
      }
    : undefined;

  return {
    ...decoded,
    accepts: decoded.accepts.map((accept) => ({
      ...accept,
      description: accept.description || resource.description,
      maxAmountRequired: accept.maxAmountRequired || accept.amount,
      mimeType: accept.mimeType || resource.mimeType,
      ...(outputSchema ? { outputSchema } : {}),
      extra: {
        ...(accept.extra || {}),
        ...(resource.serviceName ? { serviceName: resource.serviceName } : {}),
        ...(Array.isArray(resource.tags) ? { tags: resource.tags } : {}),
      },
    })),
  };
}

function projectBazaarQuote(quote) {
  const { info, schema } = quote.extensions?.bazaar || {};
  const properties = schema?.properties?.output?.properties;
  if (info?.output?.type !== "json" || !properties || !Object.hasOwn(properties, "example")) return quote;

  const hasExample = Object.hasOwn(info.output, "example");
  const partial = hasExample && getDiscoveryQuoteOutput(quote.resource.url, info.input?.method);
  if (hasExample && !partial) return quote;

  const projected = structuredClone(quote);
  const bazaar = projected.extensions.bazaar;
  if (partial) {
    bazaar.info.output = partial.info;
    bazaar.schema.properties.output.properties.example = partial.schema;
  } else {
    delete bazaar.schema.properties.output.properties.example;
  }
  return projected;
}

function projectUnpaidQuoteHeaders(headers, decoded) {
  if (decoded?.error !== UNPAID_ERROR) return headers;
  const quote = projectBazaarQuote(decoded);
  return quote === decoded ? headers : { ...headers, "PAYMENT-REQUIRED": encodePaymentRequiredHeader(quote) };
}

// Scope the legacy projection to the SDK's own unpaid response. Core 2.16
// used an empty body and 2.29 adds a single error field to the placeholder.
// Registry clients need the full body projection; the v2 header stays authoritative.
export function mirrorLegacyX402Body(response) {
  const { status, body, headers } = response;
  if (status !== 402 || headers?.["Content-Type"] !== "application/json"
      || !body || Object.getPrototypeOf(body) !== Object.prototype) return response;
  const keys = Object.keys(body);
  if (keys.length !== 0 && !(keys.length === 1 && keys[0] === "error" && body.error === UNPAID_ERROR)) return response;

  const decoded = decodePaymentRequired(headers["PAYMENT-REQUIRED"]);
  if (decoded?.error !== UNPAID_ERROR) return response;
  const compatible = legacyPaymentRequired(decoded);
  // Keep the full declaration in the legacy body. Clients echo the header's
  // Bazaar extension in PAYMENT-SIGNATURE, so this also bounds the retry.
  return {
    ...response,
    headers: projectUnpaidQuoteHeaders(headers, decoded),
    body: compatible,
  };
}

export class QuoteX402ResourceServer extends x402ResourceServer {
  validateExtensions(paymentRequired, paymentPayload) {
    const requestUrl = paymentRequired.resource?.url;
    const method = paymentRequired.extensions?.bazaar?.info?.input?.method;
    if (paymentPayload.resource && hasRequiredQuoteDescription(requestUrl, method) && paymentPayload.resource.url !== requestUrl) {
      return { valid: false, invalidReason: "payment_resource_mismatch" };
    }
    const result = super.validateExtensions(paymentRequired, paymentPayload);
    if (result.valid || result.extensionKey !== "bazaar") return result;

    // The capper can send the required input without the optional response
    // example. Match the exact server-owned projection before using the SDK
    // to validate every echoed extension.
    const echoed = paymentPayload.extensions?.bazaar?.info;
    const projected = projectBazaarQuote(paymentRequired);
    const partial = projected.extensions?.bazaar?.info?.output;
    if (projected !== paymentRequired && partial?.format === "partial-example"
        && isDeepStrictEqual(echoed?.output, partial)) {
      return super.validateExtensions(projected, paymentPayload);
    }
    for (const compact of compactQuoteBazaar(paymentRequired.extensions?.bazaar, requestUrl)) {
      if (!isDeepStrictEqual(echoed, compact.info)) continue;
      return super.validateExtensions({
        ...paymentRequired,
        extensions: { ...paymentRequired.extensions, bazaar: compact },
      }, paymentPayload);
    }
    return result;
  }
}

export function auditCredentialProblem(adapter) {
  if (adapter.getMethod() !== "GET" || adapter.getPath().toLowerCase().replace(/\/+$/, "") !== "/commerce/seller-integrity-audit") return null;
  const signature = adapter.getHeader("payment-signature");
  if (signature === undefined) {
    return adapter.getHeader("x-payment") === undefined ? null : {
      code: "unsupported_payment_header",
      detail: "Use PAYMENT-SIGNATURE with an encoded x402 version 2 credential. X-PAYMENT is the version 1 header.",
    };
  }
  let payload;
  try { payload = decodePaymentSignatureHeader(signature); } catch { /* Report the credential shape below. */ }
  if (payload?.x402Version === 1) return {
    code: "unsupported_x402_version",
    detail: "Encode an x402 version 2 credential in PAYMENT-SIGNATURE. The supplied credential uses version 1.",
  };
  if (PaymentPayloadV2Schema.safeParse(payload).success) return null;
  return { code: "invalid_payment_signature", detail: "PAYMENT-SIGNATURE must contain a readable x402 version 2 credential." };
}

export class LegacyBodyX402HTTPResourceServer extends x402HTTPResourceServer {
  extractPayment(adapter) {
    // Keep invalid audit credentials on the ordinary unsigned challenge path.
    if (auditCredentialProblem(adapter)) return null;
    return super.extractPayment(adapter);
  }

  async processHTTPRequest(context, paywallConfig) {
    // Keep the GET discovery contract on a canonical bare HEAD. The request
    // method stays HEAD, so Express still omits the body.
    if (context?.method === "HEAD" && context.adapter?.req?.res?.locals?.canonicalBareDiscovery === true) {
      context = { ...context, method: "GET" };
    }
    const result = await super.processHTTPRequest(context, paywallConfig);
    if (result.type !== "payment-error") return result;
    const response = result.response;
    const issue = response.status === 402 && auditCredentialProblem(context.adapter);
    if (issue) {
      const decoded = decodePaymentRequired(response.headers["PAYMENT-REQUIRED"]);
      void recordGatewayHttpRefusal(context.adapter, issue.code);
      const refusal = {
        ...response,
        isHtml: false,
        headers: projectUnpaidQuoteHeaders(response.headers, decoded),
        body: { ...issue, error: issue.detail, charged: false },
      };
      return { ...result, response: gatewayQuoteHelp(refusal, issue) };
    }
    if (context.paymentHeader) return result;
    const projected = mirrorLegacyX402Body(response);
    return projected === response ? result : { ...result, response: gatewayQuoteHelp(projected) };
  }
}
