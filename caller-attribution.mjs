import { isIP } from "node:net";
import { parseDictionary, parseItem } from "structured-headers";

const PRODUCTS = new Map([
  ["x402-fetch", "x402-fetch"],
  ["Claude-User", "claude"], ["Claude-SearchBot", "claude"], ["ClaudeBot", "claude"], ["Claude-Agent", "claude"],
  ["ChatGPT-User", "chatgpt"], ["OAI-SearchBot", "chatgpt"], ["GPTBot", "chatgpt"],
  ["Cursor", "cursor"], ["python-requests", "python"], ["Python-urllib", "python"],
  ["node", "node"], ["node-fetch", "node"], ["undici", "node"], ["axios", "node"], ["curl", "curl"], ["Mozilla", "browser"],
  ["agentcash", "agentcash"], ["mppx", "mppx"], ["AgentKit", "agentkit"],
  ["Go-http-client", "other"], ["Wget", "other"], ["Googlebot", "other"],
  ["PerplexityBot", "other"], ["Perplexity-User", "other"],
]);
const TOKENS = new Map([...PRODUCTS.keys()].map(token => [token.toLowerCase(), token]));
const PLATFORMS = new Set([
  "github.com", "claude.ai", "chatgpt.com", "cursor.com", "smithery.ai", "glama.ai", "x402scan.com",
  "a2a-registry.org", "clawhub.ai", "agents.samedaydesk.com", "samedaydesk.com", "neomorphic.io",
  "api.neomorphic.io", "ein.llc",
]);
const HOST_STATES = new Set(["none", "invalid", "unsafe", "unknown"]);
const SIGNATURE_PROFILES = new Set(["wg-01-dictionary", "legacy-sf-string", "rfc9421"]);
const ALGORITHMS = new Set(["ed25519", "ecdsa-p256-sha256", "ecdsa-p384-sha384", "rsa-pss-sha512", "rsa-v1_5-sha256", "hmac-sha256"]);
const PRODUCT = /[!#$%&'*+.^_\x60|~0-9a-z-]+(?:\/[!#$%&'*+.^_\x60|~0-9a-z-]+)?/iy;

export function declaredClientToken(value) {
  if (typeof value !== "string" || value.length > 80 || !/^[\x21-\x7e]+$/.test(value)) return null;
  return TOKENS.get(value.toLowerCase()) ?? null;
}

export function attributionHeader(req, name, limit = 1024) {
  // Node may discard duplicate singleton fields in req.headers.
  const raw = req?.rawHeaders;
  if (Array.isArray(raw)) {
    let count = 0;
    for (let i = 0; i < raw.length; i += 2) {
      if (raw[i].toLowerCase() === name && ++count > 1) return undefined;
    }
  }
  const value = req?.headers?.[name];
  if (value === undefined) return null;
  return typeof value === "string" && value.length <= limit && /^[\x20-\x7e]+$/.test(value)
    ? value : undefined;
}

function readUserAgent(value) {
  const unknown = { clientFamily: "unknown", userAgentPrefix: null };
  if (value === null) return { ...unknown, userAgentState: "none" };
  const invalid = { ...unknown, userAgentState: "invalid" };
  if (!value) return invalid;
  const products = new Set();
  let index = 0;
  let tokens = 0;
  while (index < value.length) {
    if (value[index] === "(" && tokens > 0) {
      let depth = 1;
      while (++index < value.length && depth) {
        if (value[index] === "\\") index++;
        else if (value[index] === "(") depth++;
        else if (value[index] === ")") depth--;
      }
      if (depth) return invalid;
    } else {
      PRODUCT.lastIndex = index;
      const match = PRODUCT.exec(value);
      if (!match) return invalid;
      const token = declaredClientToken(match[0].split("/", 1)[0]);
      if (token) products.add(token);
      tokens++;
      index = PRODUCT.lastIndex;
    }
    if (index < value.length && value[index] !== " ") return invalid;
    while (value[index] === " ") index++;
  }
  const [prefix] = products;
  return products.size === 1
    ? { clientFamily: PRODUCTS.get(prefix), userAgentPrefix: prefix, userAgentState: "declared" }
    : { ...unknown, userAgentState: "unknown" };
}

function hostObservation(value, httpsOnly = false) {
  if (value === null) return { host: null, state: "none" };
  if (!value || !/^https?:\/\/[^/]/i.test(value) || /[\s\\]/.test(value) || (!httpsOnly && value.includes(","))) {
    return { host: null, state: "invalid" };
  }
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const authority = value.match(/^https?:\/\/([^/?#]+)/i)?.[1];
    if (url.username || url.password || authority?.includes("@") || url.port || (httpsOnly && url.protocol !== "https:")
      || isIP(host.replace(/^\[|\]$/g, "")) || !host.includes(".") || host.endsWith(".")
      || /\.(?:localhost|local|internal|invalid|test|example|onion|home\.arpa)$/.test(host)) {
      return { host: null, state: "unsafe" };
    }
    if (PLATFORMS.has(host)) return { host, state: "allowlisted" };
    return { host: null, state: "unknown" };
  } catch {
    return { host: null, state: "invalid" };
  }
}

function dictionary(text) {
  const members = parseDictionary(text);
  // The SF parser implements last-wins keys. Count the already validated
  // members to refuse duplicates. Commas inside quoted strings do not count.
  const separators = text.match(/"(?:\\.|[^"\\])*"|,/g) ?? [];
  const count = 1 + separators.filter(part => part === ",").length;
  if (count !== members.size || count > 16) throw new TypeError("invalid_signature_dictionary");
  return members;
}

function observeSignature(req, now) {
  const agent = attributionHeader(req, "signature-agent", 4096);
  const input = attributionHeader(req, "signature-input", 4096);
  const signature = attributionHeader(req, "signature", 4096);
  const base = { signatureAgentHost: null, signatureAgentState: "none", signatureProfile: null, signatureAlgorithm: null };
  if (agent === null && input === null && signature === null) {
    return { ...base, signatureState: "absent", signatureVerification: "not_attempted" };
  }
  const invalid = { ...base, signatureState: "invalid", signatureVerification: "not_attempted" };
  if (!Number.isFinite(now) || agent === undefined || input === undefined || signature === undefined
    || (input === null) !== (signature === null)) return invalid;
  try {
    const legacy = agent?.trimStart().startsWith('"');
    const agents = agent === null ? new Map() : legacy ? new Map([[null, parseItem(agent)]]) : dictionary(agent);
    const hosts = new Set();
    let unknownHost = false;
    for (const [item, params] of agents.values()) {
      if (typeof item !== "string" || params.size > 0) return invalid;
      const observed = hostObservation(item, true);
      if (observed.state === "unsafe" || observed.state === "invalid") {
        return { ...invalid, signatureAgentState: observed.state };
      }
      if (observed.host) hosts.add(observed.host);
      else unknownHost = true;
    }
    const [host] = hosts;
    const profile = agent === null ? "rfc9421" : legacy ? "legacy-sf-string" : "wg-01-dictionary";
    const parsed = {
      ...base,
      signatureState: "parsed_unverified",
      signatureVerification: "unsupported",
      signatureAgentHost: !unknownHost && hosts.size === 1 ? host : null,
      signatureAgentState: agent === null ? "none" : !unknownHost && hosts.size === 1 ? "allowlisted" : "unknown",
      signatureProfile: profile,
    };
    if (input === null) return parsed;
    const inputs = dictionary(input);
    const signatures = dictionary(signature);
    if (inputs.size !== signatures.size || [...agents.keys()].some(label => label !== null && !inputs.has(label))) return invalid;
    const algorithms = new Set();
    for (const [label, [components, params]] of inputs) {
      const bytes = signatures.get(label)?.[0];
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength === 0 || !Array.isArray(components) || !components.length) return invalid;
      if (agent === null) continue; // Other RFC 9421 profiles are outside the Web Bot Auth policy.
      // A general RFC 9421 signature can accompany a Web Bot Auth signature.
      if (!legacy && !agents.has(label)) continue;
      const seconds = Math.floor(now / 1000);
      const created = params.get("created");
      const expires = params.get("expires");
      const alg = params.get("alg");
      if (params.get("tag") !== "web-bot-auth" || !Number.isSafeInteger(created) || !Number.isSafeInteger(expires)
        || created < 0 || created > seconds || expires <= seconds || expires <= created || !ALGORITHMS.has(alg)
        || typeof params.get("keyid") !== "string" || !params.get("keyid")
        || !components.some(([name]) => name === "@authority")
        || !components.some(([name, flags]) => name === "signature-agent" && (legacy ? !flags.has("key") : flags.get("key") === label))) {
        return invalid;
      }
      algorithms.add(alg);
    }
    return { ...parsed, signatureAlgorithm: algorithms.size === 1 ? [...algorithms][0] : null };
  } catch {
    return invalid;
  }
}

export const NO_CALLER_OBSERVATIONS = Object.freeze({
  clientFamily: null, userAgentPrefix: null, refererHost: null, userAgentState: null, refererState: null,
  signatureState: null, signatureVerification: null, signatureProfile: null, signatureAlgorithm: null,
  signatureAgentHost: null, signatureAgentState: null,
  sailVerification: null,
});

export function safeCallerObservations(value) {
  const out = { ...NO_CALLER_OBSERVATIONS };
  if (!value || typeof value !== "object") return out;
  const prefix = value.userAgentPrefix;
  if (value.userAgentState === "declared" && PRODUCTS.has(prefix) && PRODUCTS.get(prefix) === value.clientFamily) {
    out.clientFamily = value.clientFamily;
    out.userAgentPrefix = prefix;
    out.userAgentState = "declared";
  } else if (value.userAgentState !== null && value.userAgentState !== undefined) {
    out.clientFamily = "unknown";
    out.userAgentState = ["none", "invalid"].includes(value.userAgentState) ? value.userAgentState : "unknown";
  }
  if (value.refererState === "allowlisted" && PLATFORMS.has(value.refererHost)) {
    out.refererHost = value.refererHost;
    out.refererState = "allowlisted";
  } else if (value.refererState !== null && value.refererState !== undefined) {
    out.refererState = HOST_STATES.has(value.refererState) ? value.refererState : "unknown";
  }
  if (value.signatureState === "parsed_unverified" && value.signatureVerification === "unsupported"
    && SIGNATURE_PROFILES.has(value.signatureProfile)) {
    out.signatureState = value.signatureState;
    out.signatureVerification = value.signatureVerification;
    out.signatureProfile = value.signatureProfile;
    out.signatureAlgorithm = ALGORITHMS.has(value.signatureAlgorithm) ? value.signatureAlgorithm : null;
    if (PLATFORMS.has(value.signatureAgentHost) && value.signatureAgentState === "allowlisted") {
      out.signatureAgentHost = value.signatureAgentHost;
      out.signatureAgentState = "allowlisted";
    } else {
      out.signatureAgentState = value.signatureProfile === "rfc9421" ? "none" : "unknown";
    }
  } else if (value.signatureState !== null && value.signatureState !== undefined) {
    out.signatureState = value.signatureState === "absent" ? "absent" : "invalid";
    out.signatureVerification = "not_attempted";
    out.signatureAgentState = out.signatureState === "invalid" && ["unsafe", "invalid"].includes(value.signatureAgentState)
      ? value.signatureAgentState : "none";
  }
  if (value.sailVerification === "unsupported") out.sailVerification = "unsupported";
  return out;
}

export function requestCallerObservations(req, now = Date.now()) {
  try {
    const ua = readUserAgent(attributionHeader(req, "user-agent"));
    const referer = hostObservation(attributionHeader(req, "referer", 2048));
    return Object.freeze({ ...ua, refererHost: referer.host, refererState: referer.state,
      ...observeSignature(req, now), sailVerification: "unsupported" });
  } catch {
    // This snapshot must never drop or change an otherwise valid paid result.
    return NO_CALLER_OBSERVATIONS;
  }
}
