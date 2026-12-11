// Keyless capped trial in front of the paid page routes.
// Unpaid /read, /extract, /enrich, and /credits/pack-100 stay strict x402 402.

export const KEYLESS_TRIAL_READ_PATH = "/try/read";
export const KEYLESS_TRIAL_EXTRACT_PATH = "/try/extract";
export const FREE_CALLS_REMAINING_HEADER = "X-Free-Calls-Remaining";
export const FREE_CALLS_LIMIT_HEADER = "X-Free-Calls-Limit";
export const UPGRADE_PACK_HEADER = "X-Upgrade-Pack";
export const DEFAULT_FREE_TRIAL_DAILY_LIMIT = 5;
export const DEFAULT_PUBLIC_BASE_URL = "https://agents.samedaydesk.com";
export const CREDIT_PACK_ROUTE = "/credits/pack-100";
export const CREDIT_TOKEN_HEADER = "X-Credit-Token";

export function resolvePublicBaseUrl(env = process.env) {
  const configured = typeof env.PUBLIC_BASE_URL === "string" ? env.PUBLIC_BASE_URL.trim() : "";
  const raw = configured || DEFAULT_PUBLIC_BASE_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("PUBLIC_BASE_URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("PUBLIC_BASE_URL must be an absolute http(s) URL");
  }
  return url.origin;
}

export function parseFreeTrialDailyLimit(raw, fallback = DEFAULT_FREE_TRIAL_DAILY_LIMIT) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = String(raw).trim();
  if (!/^[1-9][0-9]{0,3}$/.test(value)) {
    throw new Error("FREE_TRIAL_DAILY_LIMIT must be an integer from 1 through 9999");
  }
  return Number(value);
}

export function utcDayKey(date) {
  return date.toISOString().slice(0, 10);
}

export function createKeylessTrialQuota({ limit = DEFAULT_FREE_TRIAL_DAILY_LIMIT, now = () => new Date() } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("keyless trial limit must be a positive integer");
  let day = utcDayKey(now());
  const counts = new Map();
  function roll() {
    const next = utcDayKey(now());
    if (next !== day) {
      counts.clear();
      day = next;
    }
    return day;
  }
  return {
    limit,
    take(ip) {
      const current = roll();
      const key = String(ip || "unknown");
      const used = counts.get(key) || 0;
      if (used >= limit) return { allowed: false, remaining: 0, limit, day: current };
      const nextUsed = used + 1;
      counts.set(key, nextUsed);
      return { allowed: true, remaining: limit - nextUsed, limit, day: current };
    },
    size() {
      roll();
      return counts.size;
    },
  };
}

export function upgradePackUrl(base) {
  return `${String(base).replace(/\/$/, "")}${CREDIT_PACK_ROUTE}`;
}

export function remoteMcpInstallLines(base) {
  const mcp = `${String(base).replace(/\/$/, "")}/mcp`;
  return [
    `claude mcp add --transport http samedaydesk ${mcp}`,
    `npx -y mcp-remote ${mcp}`,
  ];
}

export function keylessTrialExhaustedBody(base) {
  const origin = String(base).replace(/\/$/, "");
  const install = remoteMcpInstallLines(origin);
  return {
    error: "free_trial_exhausted",
    charged: false,
    message: "Today's free calls are used. Buy the $5 pack for 100 calls, pay per call, or install the remote MCP.",
    creditPack: {
      price: "$5",
      calls: 100,
      method: "GET",
      path: CREDIT_PACK_ROUTE,
      url: upgradePackUrl(origin),
      header: CREDIT_TOKEN_HEADER,
    },
    perCall: [
      { method: "GET", path: "/read", price: "$0.05", protocol: "x402" },
      { method: "GET", path: "/extract", price: "$0.05", protocol: "x402" },
    ],
    mcp: {
      url: `${origin}/mcp`,
      install: install.join("\n"),
    },
  };
}

export const MARKDOWN_PREFIX_PATH = "/md";
export const PAID_ENDPOINT_HEADER = "X-Paid-Endpoint";
export const CREDIT_PACK_POINTER_HEADER = "X-Credit-Pack";
export const TRY_LIMIT_HEADER = "X-Try-Limit";
export const MARKDOWN_PREFIX_URL_MAX = 2048;

const MARKDOWN_PREFIX_ENCODED_MAX = MARKDOWN_PREFIX_URL_MAX * 3;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function keylessTrialLlmsSection({ origin, limit }) {
  const base = String(origin).replace(/\/$/, "");
  const pack = upgradePackUrl(base);
  const [claude, remote] = remoteMcpInstallLines(base);
  return [
    `- [GET /try/read](${base}/try/read): ${limit} free public page reads per client IP per UTC day. No API key, wallet, or signup. Same Markdown as /read. Headers: X-Free-Calls-Remaining, X-Free-Calls-Limit, X-Upgrade-Pack ${pack}.`,
    `- [GET /try/extract](${base}/try/extract): the same daily cap for a structured extract. Paid calls stay on /read and /extract at $0.05. 100 calls are $5 at ${pack} with header ${CREDIT_TOKEN_HEADER}.`,
    `- [GET /md/<url>](${base}/md/https://example.com): paste a public URL at ${base}/md/<url>. ${base}/md/https://example.com and ${base}/md/example.com use the same ${limit} free reads, SSRF guard, and reader as /try/read. text/markdown by default. Accept: application/json returns the /try/read JSON. Headers: X-Paid-Endpoint ${base}/read, X-Credit-Pack ${pack}, X-Try-Limit.`,
    `- Remote MCP, two lines: \`${claude}\` then \`${remote}\`.`,
  ].join("\n");
}

export function markdownPrefixPointerHeaders(origin, limit) {
  const base = String(origin).replace(/\/$/, "");
  const cap = Number(limit);
  if (!Number.isInteger(cap) || cap < 1) throw new Error("markdown prefix limit must be a positive integer");
  return {
    [PAID_ENDPOINT_HEADER]: `${base}/read`,
    [CREDIT_PACK_POINTER_HEADER]: upgradePackUrl(base),
    [TRY_LIMIT_HEADER]: String(cap),
  };
}

export function markdownPrefixUsageDocument({ origin, limit }) {
  const base = String(origin).replace(/\/$/, "");
  const headers = markdownPrefixPointerHeaders(base, limit);
  return [
    "# Read one public page as Markdown",
    "",
    "Paste the page URL after /md/. No API key, wallet, or signup.",
    "",
    "```",
    `curl -sS ${base}/md/https://example.com`,
    `curl -sS ${base}/md/example.com`,
    "```",
    "",
    `A bare hostname gets https://. ${headers[TRY_LIMIT_HEADER]} free reads per client IP per UTC day, the same cap and SSRF guard as GET /try/read.`,
    "",
    "Send `Accept: application/json` for the same JSON as GET /try/read.",
    "",
    `High volume: ${headers[PAID_ENDPOINT_HEADER]}`,
    `100 calls for $5: ${headers[CREDIT_PACK_POINTER_HEADER]}`,
    "",
  ].join("\n");
}

export function acceptsMarkdownPrefixJson(accept) {
  if (typeof accept !== "string" || accept.trim() === "") return false;
  for (const part of accept.split(",")) {
    const [media, ...params] = part.split(";").map((item) => item.trim());
    if (media.toLowerCase() !== "application/json") continue;
    const quality = params.find((item) => /^q=/i.test(item));
    if (!quality) return true;
    const value = Number(quality.slice(2));
    if (Number.isFinite(value) && value > 0) return true;
  }
  return false;
}

export function renderMarkdownPrefixPage({ title, source, markdown }) {
  const clean = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").trim();
  const lines = [];
  const heading = clean(title);
  if (heading) lines.push(`Title: ${heading}`);
  lines.push(`Source: ${clean(source)}`);
  const body = String(markdown ?? "").replace(/\s+$/u, "");
  return `${lines.join("\n")}\n\n${body}${body ? "\n" : ""}`;
}

function validMarkdownPrefixAuthority(authority) {
  const portMatch = /:(\d{1,5})$/.exec(authority);
  let host = authority;
  if (portMatch) {
    const port = Number(portMatch[1]);
    if (port < 1 || port > 65535) return false;
    host = authority.slice(0, -portMatch[0].length);
  } else if (authority.includes(":")) {
    return false;
  }
  if (!host || host.length > 253) return false;
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!name || name.length > 253 || name.endsWith(".")) return false;
  return name.split(".").every((label) => HOST_LABEL.test(label));
}

function markdownPrefixCandidate(text) {
  if (/^https?:\/\//i.test(text)) return text;
  const collapsed = /^(https?):\/(?!\/)(.+)$/i.exec(text);
  if (collapsed) return `${collapsed[1].toLowerCase()}://${collapsed[2]}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  if (text.startsWith("//") || text.startsWith("/") || text.startsWith("\\") || text.includes("\\")) return null;
  const cut = text.search(/[/?#]/);
  const authority = cut === -1 ? text : text.slice(0, cut);
  if (!validMarkdownPrefixAuthority(authority)) return null;
  return `https://${text}`;
}

// Drop only the gateway parameter. Do not reserialize the target's query:
// duplicate keys, signed values, and an ordinary site-specific ref must survive.
function withoutAgentRef(text) {
  const query = text.indexOf("?");
  if (query === -1) return { text, ref: null, saw: false };
  const values = [];
  const kept = [];
  let stripped = false;
  for (const field of text.slice(query + 1).split("&")) {
    const params = new URLSearchParams(field);
    const name = params.keys().next().value;
    if (name === "agent_ref" || name?.startsWith("agent_ref[")) {
      stripped = true;
      if (name === "agent_ref") values.push(params.get("agent_ref"));
      continue;
    }
    kept.push(field);
  }
  return {
    text: stripped ? text.slice(0, query) + (kept.length ? `?${kept.join("&")}` : "") : text,
    ref: values.length === 1 ? values[0] : null,
    saw: values.length > 0,
  };
}

// Path remainder after /md/, including a target query string. Bare /md and /md/ are usage.
export function parseMarkdownPrefixRequest(originalUrl) {
  const hashless = String(originalUrl ?? "").split("#", 1)[0];
  if (hashless === MARKDOWN_PREFIX_PATH || hashless.startsWith(`${MARKDOWN_PREFIX_PATH}?`)) return { kind: "usage" };
  if (hashless === `${MARKDOWN_PREFIX_PATH}/` || hashless.startsWith(`${MARKDOWN_PREFIX_PATH}/?`)) return { kind: "usage" };
  if (!hashless.startsWith(`${MARKDOWN_PREFIX_PATH}/`)) return { kind: "unrelated" };
  const encoded = withoutAgentRef(hashless.slice(`${MARKDOWN_PREFIX_PATH}/`.length));
  if (encoded.text.length === 0) return { kind: "usage" };
  if (encoded.text.length > MARKDOWN_PREFIX_ENCODED_MAX) return { kind: "invalid" };
  let decoded;
  try {
    decoded = withoutAgentRef(decodeURIComponent(encoded.text));
  } catch {
    return { kind: "invalid" };
  }
  if (!decoded.text || decoded.text.length > MARKDOWN_PREFIX_URL_MAX || /[\u0000-\u001f\u007f]/.test(decoded.text)) return { kind: "invalid" };
  const url = markdownPrefixCandidate(decoded.text);
  if (!url || url.length > MARKDOWN_PREFIX_URL_MAX) return { kind: "invalid" };
  const agentRef = (decoded.saw ? decoded.ref : encoded.ref) || null;
  return agentRef ? { kind: "target", url, agentRef } : { kind: "target", url };
}

export function keylessTrialOpenApiPaths() {
  const parameter = {
    name: "url",
    in: "query",
    required: true,
    description: "Public HTTP or HTTPS page URL. Private hosts, URL credentials, and non-HTTP schemes are rejected before a free call is counted.",
    schema: { type: "string", format: "uri", maxLength: 2048, example: "https://example.com" },
  };
  const responses = {
    "200": { description: "Same JSON as the paid route. X-Free-Calls-Remaining, X-Free-Calls-Limit, and X-Upgrade-Pack name the cap and the $5 pack." },
    "400": { description: "The URL is missing or not a public HTTP or HTTPS URL. The call is not counted and nothing is charged." },
    "402": { description: "The UTC-day keyless cap for this client IP is used. The JSON names GET /credits/pack-100 with X-Credit-Token, paid /read and /extract, and a two-line remote MCP install. This 402 is not an x402 PAYMENT-REQUIRED challenge." },
  };
  return {
    [KEYLESS_TRIAL_READ_PATH]: {
      get: {
        operationId: "tryReadPublicUrl",
        tags: ["Web Data"],
        summary: "Keyless capped Markdown read of one public page. No API key, wallet, or signup. Uses the same handler and SSRF guard as GET /read.",
        parameters: [parameter],
        responses,
      },
    },
    [KEYLESS_TRIAL_EXTRACT_PATH]: {
      get: {
        operationId: "tryExtractPublicUrl",
        tags: ["Web Data"],
        summary: "Keyless capped structured extract of one public page. No API key, wallet, or signup. Uses the same handler and SSRF guard as GET /extract.",
        parameters: [parameter],
        responses,
      },
    },
  };
}
