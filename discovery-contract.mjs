import { isDeepStrictEqual } from "node:util";

import {
  declareDiscoveryExtension,
  validateDiscoveryExtension,
  validateDiscoveryExtensionSpec,
} from "@x402/extensions/bazaar";

const outputContracts = new Map();
const requestContracts = new Map();
const quoteOutputs = new Map();
const headerProfiles = new Map();
const parityGaps = [];

function sortedKeys(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : [];
}

function recordQueryParity(routeKey, extension) {
  for (const container of ["queryParams", "body"]) {
    const schema = extension.schema?.properties?.input?.properties?.[container];
    const example = extension.info?.input?.[container];
    if (!schema?.properties || !example || Array.isArray(example) || typeof example !== "object") continue;
    const schemaKeys = sortedKeys(schema.properties);
    const exampleKeys = sortedKeys(example);
    const required = Array.isArray(schema.required) ? schema.required : [];
    const missingRequired = required.filter((key) => !exampleKeys.includes(key));
    const unknown = exampleKeys.filter((key) => !schemaKeys.includes(key));
    // Optional schema fields may stay out of the public example. A synthetic
    // referral must not be copied into the callable example URL.
    if (missingRequired.length || unknown.length) {
      parityGaps.push({ routeKey, container, schemaKeys, exampleKeys });
    }
  }
}

export function discoveryParityGaps() {
  return parityGaps.map((gap) => ({ ...gap, schemaKeys: [...gap.schemaKeys], exampleKeys: [...gap.exampleKeys] }));
}

// The full response contract remains in catalog and JSON discovery. These
// paths identify useful response fields in the bounded PAYMENT-REQUIRED header.
const headerOutputFields = new Map([
  ["GET /commerce/payment-offer-preflight", ["decision", "offerCount"]],
  ["GET /commerce/seller-integrity-audit", ["decision"]],
  ["GET /chain/transaction-receipt", ["decision", "transaction.status"]],
  ["GET /commerce/contract-qualified-search", ["decision", "qualified.route"]],
  ["GET /distribution/agent-surface-budget-audit", ["decision"]],
  ["GET /conformance/sep2127-audit", ["decision"]],
  ["GET /conformance/x402-budget-audit", ["decision"]],
  ["GET /enrich", ["domain", "company.name"]],
  ["GET /deep-audit", ["summary.aiReadinessScore", "summary.grade"]],
  ["GET /read", ["url", "markdown"]],
  ["GET /commerce/ein-intake-precheck", ["stateFeeCents"]],
]);
const nullableHeaderOutputFields = new Set(["company.name", "summary.aiReadinessScore", "summary.grade"]);

// These are fixed public examples. Never copy the caller's inputs into an
// indexed declaration. All optional input fields remain in the quote schema.
const indexedHeaderExamples = new Map([
  ["GET /commerce/payment-offer-preflight", {
    queryParams: { url: "https://agents.samedaydesk.com/read?url=https://example.com" },
    outputFields: ["decision", "offerCount"],
  }],
  ["GET /commerce/seller-integrity-audit", {
    queryParams: { origin: "https://ein.llc", route: "/mcp" },
    outputFields: ["decision"],
    requiredQueryFallback: true,
  }],
  ["GET /chain/transaction-receipt", { outputFields: ["decision"], requiredQueryFallback: true }],
  ["GET /commerce/contract-qualified-search", {
    queryParams: { query: "page reader", requiredPaths: "markdown" },
    outputFields: ["decision"],
    compactFields: ["decision"],
    requiredQueryFallback: true,
  }],
  ["GET /distribution/agent-surface-budget-audit", {
    queryParams: { origin: "https://ein.llc" },
    outputFields: ["decision"],
    requiredQueryFallback: true,
  }],
  ["GET /conformance/sep2127-audit", {
    queryParams: { url: "https://example.com" },
    outputFields: ["decision"],
    requiredQueryFallback: true,
  }],
  ["GET /conformance/x402-budget-audit", {
    queryParams: { url: "https://example.com/" },
    outputFields: ["decision"],
    requiredQueryFallback: true,
  }],
  ["GET /read", { outputFields: ["url"] }],
  ["GET /commerce/ein-intake-precheck", { outputFields: ["stateFeeCents"], preserveQueryExample: true }],
]);

function pickExampleFields(example, fields) {
  return Object.fromEntries(fields.map((field) => {
    if (!Object.hasOwn(example, field)) throw new Error(`Missing discovery example field ${field}`);
    return [field, example[field]];
  }));
}

function declareQuoteOutput(example, fields) {
  const selected = pickExampleFields(example, Object.keys(fields));
  for (const [field, children] of Object.entries(fields)) {
    if (children === true) continue;
    const value = selected[field];
    selected[field] = Array.isArray(value)
      ? value.map((item) => pickExampleFields(item, children))
      : pickExampleFields(value, children);
  }
  return {
    info: { type: "json", format: "partial-example", example: selected },
    schema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(selected).map(([field, value]) => [field, {
        type: Array.isArray(value) ? "array" : value === null ? "null" : typeof value,
      }])),
      required: Object.keys(selected),
      additionalProperties: false,
    },
  };
}

/**
 * Preserve the local explicit `outputSchema` authoring shape while adapting it
 * to the Bazaar v2 contract and keep required request input intact across
 * the wire and the local projection.
 */
export function declareDiscoveryContract(config = {}) {
  const { output, outputSchema, routeKey, publishOutputExample = true, quoteOutputFields, ...rest } = config;
  if (quoteOutputFields && (!routeKey || !publishOutputExample)) {
    throw new Error("Partial quote examples require a route with a full discovery example");
  }
  let routeMethod;
  if (routeKey !== undefined) {
    const match = /^(GET|POST) \/[^?#]+$/.exec(routeKey);
    if (!match) throw new Error(`Invalid discovery route key: ${routeKey}`);
    routeMethod = match[1];
    if (!output?.example || !outputSchema) throw new Error(`Discovery route ${routeKey} requires an example and output schema`);
    if (outputContracts.has(routeKey)) throw new Error(`Duplicate discovery route key: ${routeKey}`);
  }
  const declared = declareDiscoveryExtension({
    ...rest,
    ...(output ? {
      output: {
        ...output,
        ...(outputSchema ? { schema: outputSchema } : {}),
      },
    } : {}),
  });
  // The SDK preserves required query fields but does not require their
  // container. Without this, omitting the whole query bypasses validation.
  const input = declared.bazaar?.schema?.properties?.input;
  if (input?.properties?.queryParams?.required?.length) {
    input.required = [...new Set([...(input.required ?? []), "queryParams"])];
  }
  if (!publishOutputExample && declared.bazaar?.info?.output) {
    delete declared.bazaar.info.output.example;
  }
  if (routeKey !== undefined) {
    declared.bazaar.info.input.method = routeMethod;
    const extension = structuredClone(declared.bazaar);
    const schemaResult = validateDiscoveryExtension(extension);
    const specResult = validateDiscoveryExtensionSpec(extension);
    const errors = [...(schemaResult.errors || []), ...(specResult.errors || [])];
    if (!schemaResult.valid || !specResult.valid) {
      throw new Error(`Invalid Bazaar discovery contract for ${routeKey}: ${errors.join("; ")}`);
    }
    if (quoteOutputFields) {
      const compact = declareQuoteOutput(output.example, quoteOutputFields);
      const fullOutputBytes = Buffer.byteLength(JSON.stringify([extension.info.output, outputSchema]));
      if (Buffer.byteLength(JSON.stringify([compact.info, compact.schema])) >= fullOutputBytes) {
        throw new Error(`Partial quote example does not reduce ${routeKey}`);
      }
      extension.info.output = compact.info;
      extension.schema.properties.output.properties.example = compact.schema;
      const result = validateDiscoveryExtension(extension);
      if (!result.valid) throw new Error(`Invalid partial quote example for ${routeKey}: ${result.errors.join("; ")}`);
      quoteOutputs.set(routeKey, structuredClone(compact));
    }
    outputContracts.set(routeKey, structuredClone({ example: output.example, schema: outputSchema }));
    requestContracts.set(routeKey, structuredClone({ example: extension.info.input, schema: extension.schema.properties.input }));
    recordQueryParity(routeKey, extension);
    const headerFields = headerOutputFields.get(routeKey);
    if (headerFields) {
      const indexed = indexedHeaderExamples.get(routeKey);
      headerProfiles.set(routeKey, {
        input: structuredClone(extension.info.input),
        schema: projectHeaderOutputSchema(output.example, outputSchema, headerFields),
        ...(indexed && { indexed: {
          queryParams: indexed.preserveQueryExample ? extension.info.input.queryParams : indexed.queryParams,
          example: pickExampleFields(output.example, indexed.outputFields),
          requiredQueryFallback: indexed.requiredQueryFallback,
          compactSchema: indexed.compactFields
            ? projectHeaderOutputSchema(output.example, outputSchema, indexed.compactFields)
            : undefined,
        } }),
      });
    }
  }
  return declared;
}

export function getDiscoveryQuoteOutput(resourceUrl, method) {
  try {
    const path = decodeURI(new URL(resourceUrl).pathname).replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase();
    return quoteOutputs.get(`${method} ${path}`);
  } catch {
    return undefined;
  }
}

export function getDiscoveryHeaderProfile(path, method) {
  return headerProfiles.get(`${method} ${path}`);
}

export function getDiscoveryHeaderProfileForInput(input) {
  for (const profile of headerProfiles.values()) {
    if (isDeepStrictEqual(profile.input, input)) return profile;
  }
}

function projectHeaderOutputSchema(outputExample, outputSchema, fields) {
  const projection = { type: "object", properties: {} };
  for (const field of fields) {
    const segments = field.split(".");
    const name = segments.pop();
    let target = projection;
    let schema = outputSchema;
    let example = outputExample;
    for (const parent of segments) {
      schema = schema?.properties?.[parent];
      example = example?.[parent];
      if (Array.isArray(example)) {
        target.properties[parent] ??= { type: "array", items: { type: "object", properties: {} } };
        target = target.properties[parent].items;
        schema = schema?.items;
        example = example[0];
      } else {
        target.properties[parent] ??= { type: "object", properties: {} };
        target = target.properties[parent];
      }
    }
    if (!Object.hasOwn(example ?? {}, name)) {
      throw new Error(`Unknown header output field ${field}`);
    }
    const definition = schema?.properties?.[name];
    const sampleType = typeof example[name];
    const type = definition?.type ?? (nullableHeaderOutputFields.has(field) ? [sampleType, "null"] : sampleType);
    target.properties[name] = { type };
  }
  return projection;
}

export function getDiscoveryRequestContract(routeKey) {
  const contract = requestContracts.get(routeKey);
  return contract ? structuredClone(contract) : null;
}

const SENSITIVE_INPUT_NAME = /(?:^|[-_.])(auth|authorization|bearer|cookie|credential|jwt|key|otp|pass(?:word)?|secret|session|signature|token)(?:$|[-_.])/i;
const SENSITIVE_INPUT_NAME_COLLAPSED = /(?:api|access|auth|authorization|bearer|client|cookie|credential|private|session)?(?:jwt|key|otp|pass|password|secret|signature|token)$/i;

/**
 * Pure presence test for one runtime query value. Empty and whitespace
 * strings, arrays of only absent values, null, objects, and non-finite
 * numbers are absent. Finite numbers, including 0, and booleans, including
 * false, are present. The writer projects query key names with this same
 * function and does not store the value.
 */
export function isDiscoveryQueryValuePresent(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some(isDiscoveryQueryValuePresent);
  return false;
}

/**
 * Classify whether a runtime GET request carries every required, non-secret
 * query key from its canonical Bazaar request contract. This is intentionally
 * narrower than general request validation: it never evaluates values, never
 * claims runtime validity, and leaves body, path, header, and cookie contracts
 * unmeasured until the telemetry layer can observe them safely.
 */
export function classifyDiscoveryRequestConstruction(routeKey, queryInput = []) {
  const contract = requestContracts.get(routeKey);
  if (!contract) return { status: "undeclared", requiredKeyCount: 0 };
  const method = String(contract.example?.method || "").toUpperCase();
  const querySchema = contract.schema?.properties?.queryParams;
  const required = Array.isArray(querySchema?.required) ? querySchema.required : [];
  const unsupportedExampleFields = ["body", "pathParams", "headers", "cookies"]
    .some((name) => contract.example?.[name] !== undefined);
  const safeRequired = required.every((name) => (
    typeof name === "string"
    && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name)
    && !SENSITIVE_INPUT_NAME.test(name)
    && !SENSITIVE_INPUT_NAME_COLLAPSED.test(name.replaceAll(/[-_.]/g, ""))
  ));
  if (method !== "GET" || unsupportedExampleFields || required.length === 0 || !safeRequired) {
    return { status: "not_measured", requiredKeyCount: 0 };
  }
  const query = queryInput && typeof queryInput === "object" && !Array.isArray(queryInput)
    ? queryInput
    : Object.fromEntries((Array.isArray(queryInput) ? queryInput : [])
      .filter((name) => typeof name === "string")
      .map((name) => [name, true]));
  const complete = required.every((name) => isDiscoveryQueryValuePresent(query[name]));
  return {
    status: complete ? "constructed" : "missing_required_input",
    requiredKeyCount: required.length,
  };
}

export function projectDiscoveryRequest(resourceUrl, method, contract) {
  if (!contract) return null;
  const url = new URL(resourceUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Discovery resource URL must be credential-free HTTPS");
  }
  const normalizedMethod = String(method || "GET").toUpperCase();
  const request = {
    method: normalizedMethod,
    url: url.href,
    example: structuredClone(contract.example),
    schema: structuredClone(contract.schema),
  };
  const queryParams = contract.example?.queryParams;
  if (normalizedMethod === "GET" && queryParams && typeof queryParams === "object" && !Array.isArray(queryParams)) {
    for (const [name, value] of Object.entries(queryParams).sort(([left], [right]) => left.localeCompare(right))) {
      if (!["string", "number", "boolean"].includes(typeof value)) {
        throw new Error(`Discovery query example for ${url.href} has non-scalar ${name}`);
      }
      url.searchParams.set(name, String(value));
    }
    request.exampleUrl = url.href;
  }
  return request;
}

export function getDiscoveryOutputContract(routeKey) {
  const contract = outputContracts.get(routeKey);
  return contract ? structuredClone(contract) : null;
}
