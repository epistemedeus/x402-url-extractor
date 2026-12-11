// Schema vocabulary only: exclusiveMinimum, default, multipleOf, 20-byte address,
// decimal amount, 80-90 character base58 signature, and a path pattern with no
// query. payTo, asset, amount, network, timeout, and the USD Coin version-2
// domain checks below are unchanged.
import { createHash } from "node:crypto";
import { getAddress } from "viem";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const OFFER_KEYS = ["amount", "asset", "extra", "maxTimeoutSeconds", "network", "payTo", "scheme"];
const EXTENSION_KEYS = ["bazaar", "offer-receipt", "payment-identifier"];
const OWNER_INTERNAL_ORIGINS = new Set(["https://agents.samedaydesk.com"]);
const ajv = new Ajv2020({ strictSchema: true, strictTypes: false, strictTuples: false, strictRequired: false, allowUnionTypes: true, allErrors: false });
addFormats(ajv, ["uri"]);
const SCHEMA_KEYS = ["$schema", "type", "properties", "required", "items", "additionalProperties", "const", "enum", "minimum", "maximum", "exclusiveMinimum", "default", "multipleOf", "minLength", "maxLength", "maxItems", "format", "pattern", "description"];
const SCHEMA_PATTERNS = new Set(["^[a-z0-9_]{1,32}$", "^[a-zA-Z0-9_-]+$", "^/[^/?#{}][^?#{}]*$", "^/[^?#]*$", "^(?:[1-9]|1[0-9]|20)$", "^0x[0-9a-fA-F]{64}$", "^0x[0-9a-fA-F]{40}$", "^[1-9][0-9]{0,20}$", "^[1-9A-HJ-NP-Za-km-z]{80,90}$", "^[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+){0,7}(?:,[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+){0,7}){0,15}$"]);

export function canonicalOwnedOwnerCanaryUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("OWNER_CANARY_URL must be an absolute URL"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash || parsed.port) {
    throw new Error("OWNER_CANARY_URL must be credential-free canonical HTTPS on port 443 without a fragment");
  }
  if (parsed.toString() !== value) throw new Error("OWNER_CANARY_URL must already be canonical");
  if (!OWNER_INTERNAL_ORIGINS.has(parsed.origin)) throw new Error("OWNER_CANARY_URL must use an owned internal-token origin");
  return parsed.toString();
}

export function exactKeys(value, required, label, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error(`${label} must be an object`);
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => ![...required, ...optional].includes(key))) {
    throw new Error(`${label} keys drifted`);
  }
}
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const digestJson = (value) => createHash("sha256").update(canonicalJson(value)).digest("hex");
function boundedJson(value, depth = 0) {
  if (depth > 16) throw new Error("metadata nesting limit");
  if (typeof value === "string" && value.length > 8192) throw new Error("metadata string limit");
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("metadata number invalid");
  if (value && typeof value === "object") {
    if (Object.keys(value).length > 128) throw new Error("metadata member limit");
    for (const [key, item] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("metadata key invalid");
      boundedJson(item, depth + 1);
    }
  } else if (!["string", "number", "boolean"].includes(typeof value) && value !== null) throw new Error("metadata value invalid");
}
function text(value, label, max = 4096) {
  if (typeof value !== "string" || !value.length || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new Error(`${label} metadata invalid`);
}
function tags(value) {
  if (!Array.isArray(value) || value.length > 16) throw new Error("tags metadata invalid");
  value.forEach((tag) => text(tag, "tag", 64));
}
function metadata(value) {
  if (value.description !== undefined) text(value.description, "description");
  if (value.mimeType !== undefined && value.mimeType !== "application/json") throw new Error("mimeType metadata invalid");
  if (value.serviceName !== undefined) text(value.serviceName, "serviceName", 128);
  if (value.tags !== undefined) tags(value.tags);
}
function schemaShape(schema, depth = 0) {
  if (depth > 12) throw new Error("schema depth invalid");
  exactKeys(schema, [], "schema", SCHEMA_KEYS);
  if (schema.$schema !== undefined && schema.$schema !== "https://json-schema.org/draft/2020-12/schema") throw new Error("schema dialect invalid");
  if (schema.format !== undefined && schema.format !== "uri") throw new Error("schema format unsupported");
  if (schema.pattern !== undefined && !SCHEMA_PATTERNS.has(schema.pattern)) throw new Error("schema pattern unsupported");
  if (schema.properties !== undefined) {
    exactKeys(schema.properties, [], "schema properties", Object.keys(schema.properties));
    Object.values(schema.properties).forEach((child) => schemaShape(child, depth + 1));
  }
  if (schema.items !== undefined) schemaShape(schema.items, depth + 1);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") throw new Error("schema additionalProperties invalid");
}
export function validateSchemaInfo(schema, info, label) {
  boundedJson(schema);
  schemaShape(schema);
  let validate;
  try { validate = ajv.compile(schema); } catch { throw new Error(`${label} schema malformed`); }
  try { if (!validate(info)) throw new Error(`${label} schema mismatch`); }
  finally { ajv.removeSchema(schema); }
}
function validateExtension(extension, name) {
  // Empty declarations are the legacy supported metadata contract. Proof checks still require a signed offer.
  if (Object.keys(extension || {}).length === 0) { exactKeys(extension, [], name); return; }
  exactKeys(extension, ["info"], name, ["schema"]);
  const infoKeys = { bazaar: ["input", "output"], "payment-identifier": ["required", "id"], "builder-code": ["a", "w", "s"], "offer-receipt": ["offers"] }[name];
  exactKeys(extension.info, [], `${name}.info`, infoKeys);
  if (extension.schema !== undefined) validateSchemaInfo(extension.schema, extension.info, name);
  if (name === "bazaar") {
    const { input, output } = extension.info;
    if (input !== undefined) {
      exactKeys(input, ["type", "method"], "bazaar input", ["queryParams"]);
      if (input.type !== "http" || input.method !== "GET") throw new Error("bazaar input invalid");
      if (input.queryParams !== undefined) exactKeys(input.queryParams, [], "bazaar query", Object.keys(input.queryParams));
    }
    if (output !== undefined) {
      exactKeys(output, ["type"], "bazaar output", ["example", "format"]);
      if (output.format !== undefined && (output.format !== "partial-example" || output.example === undefined || extension.schema === undefined)) throw new Error("bazaar output invalid");
      if (output.type !== "json" || (output.example !== undefined && (!output.example || typeof output.example !== "object" || Array.isArray(output.example)))) throw new Error("bazaar output invalid");
    }
  }
  if (name === "payment-identifier") {
    if (typeof extension.info.required !== "boolean" || (extension.info.id !== undefined && !/^[a-zA-Z0-9_-]{16,128}$/.test(extension.info.id))) throw new Error("payment-identifier metadata invalid");
  }
  if (name === "builder-code") {
    for (const key of ["a", "w"]) if (extension.info[key] !== undefined && !/^[a-z0-9_]{1,32}$/.test(extension.info[key])) throw new Error("builder-code metadata invalid");
    if (extension.info.s !== undefined && (!Array.isArray(extension.info.s) || extension.info.s.length > 16 || extension.info.s.some((v) => typeof v !== "string" || !/^[a-z0-9_]{1,32}$/.test(v)))) throw new Error("builder-code metadata invalid");
  }
}
function outputSchema(schema) {
  exactKeys(schema, ["input", "output"], "outputSchema");
  exactKeys(schema.input, ["type", "method"], "outputSchema input", ["queryParams"]);
  if (schema.input.type !== "http" || schema.input.method !== "GET") throw new Error("outputSchema input invalid");
  if (schema.input.queryParams !== undefined) {
    exactKeys(schema.input.queryParams, [], "queryParams", Object.keys(schema.input.queryParams));
    for (const value of Object.values(schema.input.queryParams)) {
      exactKeys(value, ["type"], "query parameter", ["description", "required", "default"]);
      if (!["string", "integer", "boolean", "number"].includes(value.type) || (value.required !== undefined && typeof value.required !== "boolean")) throw new Error("query parameter schema invalid");
      if (value.description !== undefined) text(value.description, "query description");
      if (value.default !== undefined && typeof value.default !== (value.type === "integer" ? "number" : value.type)) throw new Error("query default invalid");
    }
  }
  exactKeys(schema.output, ["type"], "outputSchema output", ["example"]);
  if (schema.output.type !== "json" || (schema.output.example !== undefined && (!schema.output.example || typeof schema.output.example !== "object" || Array.isArray(schema.output.example)))) throw new Error("outputSchema output invalid");
}
function deepFreeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}
export function lockOwnerCanaryChallenge({ paymentRequired, target, expectedAsset, expectedAmountAtomic, expectedRecipient, expectedTimeoutSeconds, expectedSchemaSha256 }) {
  canonicalOwnedOwnerCanaryUrl(target);
  boundedJson(paymentRequired);
  if (Buffer.byteLength(JSON.stringify(paymentRequired)) > 65536) throw new Error("challenge byte limit");
  exactKeys(paymentRequired, ["x402Version", "resource", "accepts", "extensions"], "challenge", ["error"]);
  if (paymentRequired.error !== undefined) text(paymentRequired.error, "error", 256);
  if (paymentRequired.x402Version !== 2) throw new Error("owner canary requires x402Version 2");
  exactKeys(paymentRequired.resource, ["url"], "resource", ["description", "mimeType", "serviceName", "tags", "iconUrl"]);
  if (paymentRequired.resource.url !== target) throw new Error("owner-canary resource URL drifted");
  metadata(paymentRequired.resource);
  if (paymentRequired.resource.iconUrl !== undefined) {
    const icon = new URL(paymentRequired.resource.iconUrl);
    if (icon.protocol !== "https:" || icon.username || icon.password || icon.hash) throw new Error("resource icon invalid");
  }
  if (!Array.isArray(paymentRequired.accepts) || paymentRequired.accepts.length !== 1) throw new Error("owner canary requires exactly one payment offer");
  const offer = paymentRequired.accepts[0];
  exactKeys(offer, OFFER_KEYS, "owner-canary offer", ["description", "maxAmountRequired", "mimeType", "outputSchema"]);
  exactKeys(offer.extra, ["name", "version"], "owner-canary offer.extra", ["serviceName", "tags"]);
  exactKeys(paymentRequired.extensions, EXTENSION_KEYS, "owner-canary extensions", ["builder-code"]);
  metadata(offer); metadata(offer.extra);
  if (offer.outputSchema !== undefined) outputSchema(offer.outputSchema);
  for (const [name, extension] of Object.entries(paymentRequired.extensions)) validateExtension(extension, name);
  if (offer.scheme !== "exact" || offer.network !== "eip155:8453") throw new Error("owner canary requires exact EIP-3009 on Base mainnet");
  if (getAddress(offer.asset) !== getAddress(expectedAsset)) throw new Error("owner-canary asset drifted");
  if (typeof offer.amount !== "string" || !/^[1-9][0-9]{0,77}$/.test(offer.amount) || offer.amount !== String(expectedAmountAtomic)) throw new Error("owner-canary amount drifted");
  if (offer.maxAmountRequired !== undefined && offer.maxAmountRequired !== offer.amount) throw new Error("owner-canary amount alias drifted");
  if (getAddress(offer.payTo) !== getAddress(expectedRecipient)) throw new Error("owner-canary recipient drifted");
  if (!Number.isSafeInteger(expectedTimeoutSeconds) || expectedTimeoutSeconds < 1 || expectedTimeoutSeconds > 900 || offer.maxTimeoutSeconds !== expectedTimeoutSeconds) throw new Error("owner-canary timeout drifted");
  if (offer.extra.name !== "USD Coin" || offer.extra.version !== "2") throw new Error("owner-canary EIP-712 domain drifted");
  const snapshot = structuredClone(paymentRequired);
  // This digest locks this exact execution, including proof bytes. It is never a permanent expected live challenge.
  const digest = digestJson(snapshot);
  const semantic = structuredClone(snapshot);
  delete semantic.error;
  const proof = semantic.extensions["offer-receipt"];
  if (proof.info?.offers) proof.info.offers = proof.info.offers.map(({ format, acceptIndex, payload }) => ({ format, acceptIndex, payload: payload ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "validUntil")) : null }));
  const schemaDigest = digestJson(semantic);
  if (expectedSchemaSha256 !== undefined && (!/^[a-f0-9]{64}$/.test(expectedSchemaSha256) || expectedSchemaSha256 !== schemaDigest)) throw new Error("owner-canary semantic schema drifted");
  deepFreeze(snapshot);
  return Object.freeze({ offer: snapshot.accepts[0], digest, schemaDigest, snapshot });
}
