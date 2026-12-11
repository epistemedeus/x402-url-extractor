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

export function keylessTrialLlmsSection({ origin, limit }) {
  const base = String(origin).replace(/\/$/, "");
  const pack = upgradePackUrl(base);
  const [claude, remote] = remoteMcpInstallLines(base);
  return [
    `- [GET /try/read](${base}/try/read): ${limit} free public page reads per client IP per UTC day. No API key, wallet, or signup. Same Markdown as /read. Headers: X-Free-Calls-Remaining, X-Free-Calls-Limit, X-Upgrade-Pack ${pack}.`,
    `- [GET /try/extract](${base}/try/extract): the same daily cap for a structured extract. Paid calls stay on /read and /extract at $0.05. 100 calls are $5 at ${pack} with header ${CREDIT_TOKEN_HEADER}.`,
    `- Remote MCP, two lines: \`${claude}\` then \`${remote}\`.`,
  ].join("\n");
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
