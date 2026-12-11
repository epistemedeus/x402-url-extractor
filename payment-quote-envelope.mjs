import { STATUS_CODES } from "node:http";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { PaymentRequiredV2Schema } from "@x402/core/schemas";
import { validateDiscoveryExtension, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";
import { ENRICH_QUOTE_DESCRIPTION, READ_HEADER_DESCRIPTION } from "./bazaar-buyer-copy.mjs";
import { getDiscoveryHeaderProfile, getDiscoveryHeaderProfileForInput } from "./discovery-contract.mjs";
import { CIRCLE_GATEWAY_PATH } from "./circle-gateway-route.mjs";
import { PAYMENT_OFFER_PREFLIGHT_PATH } from "./payment-offer-preflight.mjs";

export const PAYMENT_QUOTE_HTTP1_LIMIT = 6500;
export const preparePaymentQuoteHeaders = Symbol("preparePaymentQuoteHeaders");

// Optional display text on payment offers. Discovery and the x402 legacy body
// keep the full descriptions. The resource URL and signed terms stay intact.
export const PAYMENT_QUOTE_DESCRIPTIONS = Object.freeze({
  [PAYMENT_OFFER_PREFLIGHT_PATH]: "Compare payment offers and response readiness for one HTTPS URL.",
  "/work/opportunity-preflight": "Evaluate an agent-work opportunity before committing.",
  "/distribution/agent-discoverability-audit": "Audit one public service across x402 and MPP catalogs.",
  "/commerce/settlement-proof": "Verify a Base USDC settlement against the chain receipt.",
  "/chain/solana-transaction-receipt": "Verify one Solana transaction against its chain receipt.",
  "/commerce/seller-integrity-audit": "Audit seller payment terms.",
  "/distribution/agent-surface-budget-audit": "API size",
  "/conformance/sep2127-audit": "SEP-2127 wire",
  "/conformance/x402-budget-audit": "402 byte budget",
  "/chain/transaction-receipt": "Read a Base or Ethereum receipt.",
  "/commerce/contract-qualified-search": "Find APIs by response contract.",
  "/enrich": ENRICH_QUOTE_DESCRIPTION,
  "/deep-audit": "Audit a site's AI search readiness.",
  "/read": READ_HEADER_DESCRIPTION,
});
// Buyer-facing descriptions specific to the x402 header. Catalog, JSON and
// MPP descriptions remain owned by the route declarations.
const headerDescriptions = Object.freeze({
  [PAYMENT_OFFER_PREFLIGHT_PATH]: "x402 preflight and MPP 402 check for one HTTPS URL: inspect PAYMENT-REQUIRED, Bazaar metadata, CORS, price, network and payTo safety before paying.",
  "/commerce/seller-integrity-audit": "x402 and MPP seller integrity audit for one paid route: inspect 402 terms, Bazaar schema, CORS and required response paths before the next paid retry.",
  "/chain/transaction-receipt": "Base or Ethereum transaction receipt from one hash: check success or revert, block time, gas fees and ERC-20 or USDC transfers without signing or sending funds.",
  "/commerce/contract-qualified-search": "Contract-qualified API search for x402 and MPP buyers: find paid routes with required JSON output paths, price limits and machine-buyable response contracts.",
  "/distribution/agent-surface-budget-audit": "MCP and OpenAPI context budget audit for one public service: measure discovery bytes, estimated tokens and selection contracts before calling or paying.",
  "/conformance/sep2127-audit": "SEP-2127 wire audit for one HTTPS origin: server card, catalog 0.9, ETag, HEAD, OPTIONS, charset, MCP readOnlyHint, and agent registration.",
  "/conformance/x402-budget-audit": "x402 header budget for one HTTPS URL: PAYMENT-REQUIRED bytes, HTTP/1 header block, Bazaar, CORS, and MPP challenge.",
  "/read": READ_HEADER_DESCRIPTION,
  "/commerce/ein-intake-precheck": "US company formation and EIN filing eligibility and state fee precheck for AI agents: returns state fees and 149 USD / 299 USD plus state fee intake details.",
});

function headerDescriptionFor(path, method) {
  return (method === "GET" || method === "HEAD") && Object.hasOwn(headerDescriptions, path)
    ? headerDescriptions[path] : undefined;
}

export function hasRequiredQuoteDescription(url, method) {
  try { return Boolean(headerDescriptionFor(new URL(url).pathname.toLowerCase().replace(/\/+$/, ""), method)); }
  catch { return false; }
}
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

// Only plain field-based request schemas can be narrowed to the required
// inputs. The smaller example remains a valid request under the full
// declaration. Keep conditional or cross-field rules intact.
const FIELD_SCHEMA_KEYS = new Set(["type", "properties", "required", "additionalProperties", "title"]);

function keepRequiredFields(input, inputSchema, container) {
  const example = input[container];
  const schema = inputSchema.properties[container];
  if (!example || Array.isArray(example) || typeof example !== "object"
      || schema?.type !== "object" || !schema.properties
      || (schema.required !== undefined && !Array.isArray(schema.required))
      || Object.keys(schema).some(key => !FIELD_SCHEMA_KEYS.has(key))) return;

  const required = new Set(schema.required ?? []);
  if (Object.keys(schema.properties).length === required.size) return;
  input[container] = Object.fromEntries(Object.entries(example).filter(([key]) => required.has(key)));
  inputSchema.properties[container] = {
    ...schema,
    properties: Object.fromEntries(Object.entries(schema.properties).filter(([key]) => required.has(key))),
    additionalProperties: false,
  };
}

function compactInput(input, inputSchema, { preserveEnum = false } = {}) {
  for (const key of ["type", "method", "bodyType"]) {
    const field = inputSchema.properties?.[key];
    if (typeof input[key] === "string" && field
        && (field.type === undefined || field.type === "string")
        && Object.keys(field).every(name => ["type", "const", "enum"].includes(name))
        && ((field.const === input[key] && field.enum === undefined)
          || (field.const === undefined && Array.isArray(field.enum)
            && (!preserveEnum || field.enum.length === 1) && field.enum.includes(input[key])))) {
      inputSchema.properties[key] = { const: input[key] };
    }
  }
}

function copyFixedInput(typed, profile) {
  // The header example is the route's public contract, not the caller's query.
  // Every schema property stays so the challenge matches the catalog example.
  if (profile.input?.queryParams) typed.info.input.queryParams = structuredClone(profile.input.queryParams);
  if (profile.input?.body) typed.info.input.body = structuredClone(profile.input.body);
}

function optional(schema, field) {
  return schema.required === undefined || (Array.isArray(schema.required) && !schema.required.includes(field));
}

function* legacyCompactQuoteBazaar(bazaar) {
  const inputSchema = bazaar?.schema?.properties?.input;
  if (bazaar?.info?.input?.type !== "http" || !inputSchema?.properties) return;

  const schema = omitSchemaDescriptions(bazaar.schema);
  const info = { ...bazaar.info, input: { ...bazaar.info.input } };
  const output = schema.properties.output;
  if (output?.properties && optional(output, "example")) {
    const { example, format, ...rest } = info.output ?? {};
    if (info.output) info.output = optional(output, "format") ? rest : { ...rest, format };
    delete output.properties.example;
  }
  compactInput(info.input, schema.properties.input);
  yield { ...bazaar, info, schema };

  const minimal = structuredClone({ ...bazaar, info, schema });
  if (optional(minimal.schema, "output")) {
    delete minimal.info.output;
    delete minimal.schema.properties.output;
  }
  for (const container of ["queryParams", "body"]) {
    keepRequiredFields(minimal.info.input, minimal.schema.properties.input, container);
  }
  yield minimal;
}

// The retry validator matches the exact server-owned info from either
// header projection. The legacy JSON body retains the full declaration.
export function* compactQuoteBazaar(bazaar, resourceUrl) {
  const method = bazaar?.info?.input?.method;
  if (hasRequiredQuoteDescription(resourceUrl, method)) {
    const path = new URL(resourceUrl).pathname.toLowerCase().replace(/\/+$/, "");
    for (const { declaration } of requiredBazaarCandidates(bazaar, getDiscoveryHeaderProfile(path, "GET"))) {
      yield declaration;
    }
    return;
  }
  const profile = getDiscoveryHeaderProfileForInput(bazaar?.info?.input);
  if (profile?.indexed) yield* indexedQuoteBazaar(bazaar, profile);
  const typed = profile && typedQuoteBazaar(bazaar, profile.schema);
  if (typed && validBazaar(typed)) yield typed;
  yield* legacyCompactQuoteBazaar(bazaar);
}

function* indexedQuoteBazaar(bazaar, profile, preserveInput = false) {
  const { queryParams, example, compactSchema, requiredQueryFallback } = profile.indexed;
  const outputSchemas = [profile.schema];
  if (compactSchema) outputSchemas.push(compactSchema);
  // Full catalog keys first. Indexed and required-only shapes are only used
  // when the full contract cannot share the receipt-sized header with its links.
  const inputs = ["catalog"];
  if (!preserveInput && queryParams) inputs.push("indexed");
  if (!preserveInput && queryParams && requiredQueryFallback) inputs.push("indexed-required");
  if (!preserveInput && requiredQueryFallback) inputs.push("required");
  for (const input of inputs) {
    for (const outputSchema of outputSchemas) {
      const typed = typedQuoteBazaar(bazaar, outputSchema);
      if (!typed) return;
      if (!preserveInput && input === "catalog") copyFixedInput(typed, profile);
      if (input === "indexed" || input === "indexed-required") typed.info.input.queryParams = structuredClone(queryParams);
      if (input === "indexed-required" || input === "required") {
        keepRequiredFields(typed.info.input, typed.schema.properties.input, "queryParams");
      }
      const withExample = {
        ...typed,
        info: { ...typed.info, output: { type: "json", format: "partial-example", example } },
      };
      if (validBazaar(withExample)) yield withExample;
      if (validBazaar(typed)) yield typed;
    }
  }
}

function typedQuoteBazaar(bazaar, outputSchema) {
  if (!bazaar.info?.output || !bazaar.schema?.properties?.output?.properties) return;
  const schema = omitSchemaDescriptions(bazaar.schema);
  const info = { ...bazaar.info, input: { ...bazaar.info.input }, output: { type: "json" } };
  compactInput(info.input, schema.properties.input, { preserveEnum: true });
  schema.properties.output.properties.example = outputSchema;
  return { ...bazaar, info, schema };
}

function validBazaar(bazaar) {
  return validateDiscoveryExtensionSpec(bazaar).valid && validateDiscoveryExtension(bazaar).valid;
}

function hasTypedFields(schema, fields) {
  return schema?.type === fields.type
    && (!fields.items || hasTypedFields(schema.items, fields.items))
    && Object.entries(fields.properties ?? {}).every(([name, field]) =>
      hasTypedFields(schema.properties?.[name], field));
}

function* essentialBazaar(bazaar) {
  // These small structural schemas use keywords shared by the SDK's default
  // dialect. Keep every field constraint and the typed output declaration.
  const { $schema: _dialect, ...schema } = bazaar.schema;
  yield { ...bazaar, schema };
  // The SDK's spec validator already requires an info object containing the
  // protocol input. Omit the optional JSON output marker and keep its type schema.
  if (bazaar.info.output?.type === "json" && !Object.hasOwn(bazaar.info.output, "example") && optional(schema, "output")) {
    const { type: _object, ...structuralSchema } = schema;
    const { output: _outputMarker, ...info } = bazaar.info;
    yield { ...bazaar, info, schema: structuralSchema };
  }
}

function* requiredBazaarCandidates(bazaar, profile, canonicalBareDiscovery = false) {
  if (!bazaar || !profile?.indexed) return;
  const requiredOutput = profile.indexed.compactSchema ?? profile.schema;
  const output = bazaar.schema?.properties?.output?.properties?.example;
  const fullFitsContract = hasTypedFields(output, requiredOutput) && validBazaar(bazaar);
  let smallest = fullFitsContract ? bazaar : undefined;
  let smallestBytes = smallest ? Buffer.byteLength(JSON.stringify(smallest)) : Infinity;
  if (fullFitsContract) yield { declaration: bazaar };
  for (const declaration of indexedQuoteBazaar(bazaar, profile, canonicalBareDiscovery)) {
    yield { declaration };
    if (canonicalBareDiscovery) continue;
    const bytes = Buffer.byteLength(JSON.stringify(declaration));
    if (bytes < smallestBytes) {
      smallest = declaration;
      smallestBytes = bytes;
    }
  }
  if (!smallest || canonicalBareDiscovery) return;
  for (const declaration of essentialBazaar(smallest)) {
    if (validBazaar(declaration)) yield { declaration, essential: true };
  }
}

function requestTarget(response) {
  return String(response.req?.originalUrl || response.req?.url || "");
}

function crowdedPreflight(response, routePath) {
  return routePath === PAYMENT_OFFER_PREFLIGHT_PATH
    && Buffer.byteLength(requestTarget(response)) >= 288;
}

function fitRequiredQuote(response, setHeader, quote, description, profile, routePath = "") {
  const canonicalBareDiscovery = response.locals?.canonicalBareDiscovery === true;
  const { bazaar, ...financial } = quote.extensions ?? {};
  const resource = { ...quote.resource, description };
  // Optional display metadata remains available in the full response and catalog.
  const { iconUrl: _icon, ...withoutIcon } = resource;
  const limitedTags = { ...withoutIcon, tags: resource.tags?.slice(0, 1) };
  const displays = [resource];
  if (resource.iconUrl !== undefined) displays.push(withoutIcon);
  if (!canonicalBareDiscovery && resource.tags?.length > 1) displays.push(limitedTags);
  const { mimeType: _mimeType, ...essentialResource } = limitedTags;
  const { error, ...essentialQuote } = quote;
  if (error && error !== "Payment required") essentialQuote.error = error;
  for (const { declaration, essential } of requiredBazaarCandidates(bazaar, profile, canonicalBareDiscovery)) {
    for (const display of essential ? [essentialResource] : displays) {
      setHeader.call(response, PAYMENT_REQUIRED, encodePaymentRequiredHeader({
        ...(essential || canonicalBareDiscovery ? essentialQuote : quote),
        resource: display, extensions: { ...financial, bazaar: declaration },
      }));
      if (fitsHttp1Quote(response)) return true;
    }
    // Omit only optional list whitespace. Every exposed name stays in order.
    const expose = response.getHeader("Access-Control-Expose-Headers");
    if (essential && typeof expose === "string") {
      const compact = expose.replace(/,[ \t]+/g, ",");
      if (compact !== expose) {
        setHeader.call(response, "Access-Control-Expose-Headers", compact);
        if (fitsHttp1Quote(response)) {
          setHeader.call(response, "Access-Control-Expose-Headers", expose);
          if (!fitsHttp1Quote(response)) setHeader.call(response, "Access-Control-Expose-Headers", compact);
          return true;
        }
        setHeader.call(response, "Access-Control-Expose-Headers", expose);
      }
    }
  }
  // The 288-byte preflight target stays a budget refusal. Shorter preflight
  // quotes may drop the discovery link list and still keep signed extensions.
  if (crowdedPreflight(response, routePath)) return false;
  const restoreTransport = stripTransportHeaders(response);
  if (fitsHttp1Quote(response)) return true;
  const link = response.getHeader("Link");
  if (link !== undefined) response.removeHeader("Link");
  if (fitsHttp1Quote(response)) return true;
  if (routePath === PAYMENT_OFFER_PREFLIGHT_PATH) {
    if (link !== undefined) response.setHeader("Link", link);
    restoreTransport();
    return false;
  }
  const encoded = response.getHeader(PAYMENT_REQUIRED);
  if (typeof encoded === "string") {
    try {
      const current = decodePaymentRequiredHeader(encoded);
      const extensions = slimPaymentIdentifier(slimBuilderDescriptions(current.extensions || {}, current.extensions?.bazaar));
      setHeader.call(response, PAYMENT_REQUIRED, encodePaymentRequiredHeader({ ...current, extensions }));
      if (fitsHttp1Quote(response)) return true;
      response.removeHeader("Cache-Control");
      if (fitsHttp1Quote(response)) return true;
    } catch {
      // Keep the restored challenge unavailable rather than sending a partial header.
    }
  }
  if (link !== undefined) response.setHeader("Link", link);
  restoreTransport();
  return false;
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

function stripTransportHeaders(response) {
  const saved = {
    powered: response.getHeader("X-Powered-By"),
    etag: response.getHeader("ETag"),
    expose: response.getHeader("Access-Control-Expose-Headers"),
    cache: response.getHeader("Cache-Control"),
  };
  // Link stays. Help and discovery links are one field, and the help wrapper
  // budgets the quote with that field already present.
  response.removeHeader("X-Powered-By");
  response.removeHeader("ETag");
  return () => {
    if (saved.powered !== undefined) response.setHeader("X-Powered-By", saved.powered);
    if (saved.etag !== undefined) response.setHeader("ETag", saved.etag);
    if (saved.expose !== undefined) response.setHeader("Access-Control-Expose-Headers", saved.expose);
    if (saved.cache !== undefined) response.setHeader("Cache-Control", saved.cache);
  };
}

function withoutDescriptionText(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(withoutDescriptionText);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "description")
    .map(([key, entry]) => [key, withoutDescriptionText(entry)]));
}

function slimBuilderDescriptions(extensions, bazaar) {
  const builder = extensions?.["builder-code"];
  if (!builder?.schema) return { ...extensions, bazaar };
  return {
    ...extensions,
    bazaar,
    "builder-code": { ...builder, schema: withoutDescriptionText(builder.schema) },
  };
}

function slimPaymentIdentifier(extensions) {
  const identifier = extensions?.["payment-identifier"];
  if (!identifier?.schema) return extensions;
  const { schema, ...info } = identifier;
  return { ...extensions, "payment-identifier": info };
}

function fitBareQuote(response, setHeader, quote, bazaar) {
  // Last chance before a 503. Drop display headers and schema dialect text.
  // Query and body property names stay. Prefer the full service tags and mime.
  const restoreTransport = stripTransportHeaders(response);
  const { description, iconUrl, ...withMime } = quote.resource || {};
  const oneTag = Array.isArray(withMime.tags) && withMime.tags.length > 1
    ? { ...withMime, tags: withMime.tags.slice(0, 1) } : withMime;
  const { mimeType, ...withoutMime } = oneTag;
  const { error, ...withoutDefaultError } = quote;
  const payable = error && error !== "Payment required" ? quote : withoutDefaultError;
  const declarations = [];
  for (const declaration of essentialBazaar(bazaar)) {
    if (validBazaar(declaration)) declarations.push(declaration);
  }
  let fits = false;
  let last;
  for (const resource of [withMime, oneTag, withoutMime]) {
    for (const declaration of declarations) {
      last = { resource, declaration };
      setHeader.call(response, PAYMENT_REQUIRED, encodePaymentRequiredHeader({
        ...payable, resource, extensions: { ...quote.extensions, bazaar: declaration },
      }));
      if (fitsHttp1Quote(response)) {
        fits = true;
        break;
      }
    }
    if (fits) break;
  }
  let link;
  if (!fits && last) {
    link = response.getHeader("Link");
    if (link !== undefined) response.removeHeader("Link");
    setHeader.call(response, PAYMENT_REQUIRED, encodePaymentRequiredHeader({
      ...payable, resource: last.resource, extensions: { ...quote.extensions, bazaar: last.declaration },
    }));
    fits = fitsHttp1Quote(response);
  }
  if (!fits && last) {
    const extensions = slimPaymentIdentifier(slimBuilderDescriptions(quote.extensions, last.declaration));
    setHeader.call(response, PAYMENT_REQUIRED, encodePaymentRequiredHeader({
      ...payable, resource: last.resource, extensions,
    }));
    fits = fitsHttp1Quote(response);
    if (!fits) {
      const expose = response.getHeader("Access-Control-Expose-Headers");
      if (typeof expose === "string") response.setHeader("Access-Control-Expose-Headers", expose.replace(/,[ \t]+/g, ","));
      response.removeHeader("Cache-Control");
      fits = fitsHttp1Quote(response);
    }
  }
  if (!fits) {
    if (link !== undefined) response.setHeader("Link", link);
    restoreTransport();
  }
  return fits;
}

function replyWithJson(res, send, body, callback) {
  res.removeHeader("ETag");
  res.removeHeader("Content-Length");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  if (res.req?.method === "HEAD") {
    return typeof callback === "function" ? send.call(res, callback) : send.call(res);
  }
  return send.call(res, body, "utf8", callback);
}

// Runs at the end of the shared HTTP response path, after CORS, MPP and
// route-owned fields are set. Keep all payment and receipt fields in the
// standard x402 header. When the full contract cannot fit, keep a valid
// route-specific Bazaar input in the header and the full contract in JSON.
export function capPaymentQuoteEnvelope(req, res, next) {
  const send = res.end;
  const setHeader = res.setHeader;
  res.end = function endPaymentQuote(chunk, encoding, callback) {
    if (this.statusCode !== 402 || this.headersSent) {
      return send.apply(this, arguments);
    }
    const undoPreparedHeaders = this[preparePaymentQuoteHeaders]?.(chunk, encoding);
    const path = req.path.toLowerCase().replace(/\/+$/, "");
    // A canonical bare HEAD carries the GET quote. Other HEAD routes stay
    // distinct so their Bazaar method remains HEAD.
    const quoteMethod = req.method === "HEAD" && res.locals?.canonicalBareDiscovery === true ? "GET" : req.method;
    const headerDescription = headerDescriptionFor(path, quoteMethod);
    // Keep the existing x402-only wire projection. The typed profile is for
    // Gateway quotes where an MPP challenge shares the same HTTP budget.
    const mppChallenge = this.getHeader("WWW-Authenticate");
    const profile = typeof mppChallenge === "string" && mppChallenge.startsWith("Payment ")
      ? getDiscoveryHeaderProfile(path, quoteMethod)
      : undefined;
    const fitsOriginal = fitsHttp1Quote(this);
    const done = [callback, encoding, chunk].find(value => typeof value === "function");
    const encoded = this.getHeader(PAYMENT_REQUIRED);
    // A refused MPP credential can carry its ordinary MPP-only challenge.
    if (encoded === undefined && fitsOriginal) return send.apply(this, arguments);
    let quote;
    try {
      if (typeof encoded === "string") {
        const decoded = decodePaymentRequiredHeader(encoded);
        if (PaymentRequiredV2Schema.safeParse(decoded).success) quote = decoded;
      }
    } catch {
      // An unreadable oversized quote follows the same unavailable response.
    }
    const { bazaar, ...paymentExtensions } = quote?.extensions ?? {};
    const sendFittingQuote = () => {
      // Circle Gateway's unpaid 402 body is {}. Its header already carries
      // Bazaar. Copy that extension into the body when the quote fits.
      // Every other fitting quote keeps the body its handler wrote.
      if (!bazaar || path !== CIRCLE_GATEWAY_PATH) return send.apply(this, arguments);
      const replacement = preserveDiscoveryInBody(chunk, typeof encoding === "string" ? encoding : "utf8", quote);
      return replacement === undefined ? send.apply(this, arguments) : replyWithJson(this, send, replacement, done);
    };
    // MPP can furnish its own x402-shaped credential challenge. Its mppx
    // extension identifies that response, distinct from a Gateway Bazaar quote.
    if (fitsOriginal && !bazaar && Object.hasOwn(paymentExtensions, "mppx")) return send.apply(this, arguments);
    if (!headerDescription && !profile && fitsOriginal) return sendFittingQuote();
    if (!headerDescription && fitsOriginal && (!bazaar || (!profile?.indexed && bazaar.schema?.properties?.output?.properties?.example?.properties))) {
      return sendFittingQuote();
    }
    if (headerDescription && quote) {
      const banner = this.getHeader("X-Powered-By");
      const etag = this.getHeader("ETag");
      this.removeHeader("X-Powered-By");
      this.removeHeader("ETag");
      if (fitRequiredQuote(this, setHeader, quote, headerDescription, getDiscoveryHeaderProfile(path, "GET"), path)) {
        const replacement = preserveDiscoveryInBody(chunk, typeof encoding === "string" ? encoding : "utf8", quote);
        return replacement === undefined ? send.apply(this, arguments) : replyWithJson(this, send, replacement, done);
      }
      if (banner !== undefined) this.setHeader("X-Powered-By", banner);
      if (etag !== undefined) this.setHeader("ETag", etag);
    } else if (bazaar) {
      const description = PAYMENT_QUOTE_DESCRIPTIONS[path];
      const projected = {
        ...quote,
        resource: description ? { ...quote.resource, description } : quote.resource,
        extensions: { ...paymentExtensions, bazaar: { ...bazaar, schema: omitSchemaDescriptions(bazaar.schema) } },
      };
      // These display fields also appear in the full body and catalog.
      const { description: _description, iconUrl: _icon, ...essentialResource } = projected.resource;
      let fits = false;
      const typed = !fits && profile && typedQuoteBazaar(bazaar, profile.schema);
      if (typed && validBazaar(typed)) {
        const candidate = { ...projected, resource: essentialResource, extensions: { ...paymentExtensions, bazaar: typed } };
        const etag = this.getHeader("ETag");
        this.removeHeader("ETag");
        setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader(candidate));
        fits = fitsHttp1Quote(this);
        if (!fits && etag !== undefined) setHeader.call(this, "ETag", etag);
      }
      if (!fits && fitsOriginal) {
        setHeader.call(this, PAYMENT_REQUIRED, encoded);
        return send.apply(this, arguments);
      }
      if (!fits) {
        // Use the setter before route adapters patch it to enrich terms.
        setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader(projected));
        fits = fitsHttp1Quote(this) && validBazaar(projected.extensions.bazaar);
      }
      if (!fits) {
        for (const compact of legacyCompactQuoteBazaar(bazaar)) {
          if (!validBazaar(compact)) continue;
          const candidate = { ...projected, extensions: { ...paymentExtensions, bazaar: compact } };
          setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader(candidate));
          fits = fitsHttp1Quote(this);
          if (!fits) {
            setHeader.call(this, PAYMENT_REQUIRED, encodePaymentRequiredHeader({ ...candidate, resource: essentialResource }));
            fits = fitsHttp1Quote(this);
          }
          if (!fits) fits = fitBareQuote(this, setHeader, candidate, compact);
          if (fits) break;
        }
      }
      if (fits) {
        const replacement = preserveDiscoveryInBody(chunk, typeof encoding === "string" ? encoding : "utf8", quote);
        return replacement === undefined ? send.apply(this, arguments) : replyWithJson(this, send, replacement, done);
      }
    }
    // Never issue a challenge whose required terms cannot fit. Preserve every
    // required field on payable responses instead of trimming signed data.
    undoPreparedHeaders?.();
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
