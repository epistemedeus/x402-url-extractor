import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isPilotQa } from "../agentic-attribution.mjs";
import { commerceOriginClass, decodeResponseSettlement } from "../commerce-events.mjs";
import { parseMarkdownPrefixRequest } from "../keyless-trial.mjs";
import { usdcTermsForNetwork } from "../x402-payment-terms.mjs";

const ORIGIN = "https://agents.samedaydesk.com";
const PROGRAM_PATH = "/.well-known/agent-referral.json";
const METRICS_PATH = "/metrics/public";
const ROUTES = ["/md", "/mcp/compact", "/mcp", "/read", "/extract", "/enrich", "/credits/pack-100"];
const CAPACITY = 1_000;
const WALLET = /^0x[0-9a-fA-F]{40}$/;
const SLUG = /^[a-z0-9][a-z0-9_-]{1,38}[a-z0-9]$/i;
const TX = /^0x[0-9a-fA-F]{64}$/;
const AMOUNT = /^[1-9][0-9]{0,20}$/;
const PROGRAM = {
  program: "samedaydesk-agent-partner-v1",
  how_to_attribute: {
    query: "?agent_ref=<0x-wallet-or-agent-slug>",
    header: "X-Agent-Ref: <0x-wallet-or-agent-slug>",
    instructions: "Repeat the same ID on the paid request. A valid header takes priority. Check X-Agent-Ref-Accepted for the normalized ID.",
    markdown: "The gateway removes agent_ref before reading the target page. The page keeps its own ref parameter.",
  },
  supported_surfaces: [
    "/md/<url>", ...ROUTES.slice(1),
    "https://samedaydesk.com/care/buy?offer=<slug>&agent_ref=<id>",
  ],
  partner_terms: {
    gateway_paid_volume_share_bps: 1000,
    repair_checkout_referral_share_bps: 1000,
    settlement_currency: "USDC",
    settlement_network: "eip155:8453",
    reward_type: "off_chain_pack_credits",
    gas_fees_usdc: 0,
    on_chain_split: false,
  },
  settlement_basis: "Earn 10% of settled USDC volume as off-chain pack credits. Use the accepted ID in the paid resource URL or request header. The payment has one recipient.",
  metrics_url: `${ORIGIN}${METRICS_PATH}`,
};

export function sanitizeAgentRef(value) {
  if (typeof value !== "string" || (!WALLET.test(value) && !SLUG.test(value))) return null;
  return value.toLowerCase();
}

function one(value) {
  return typeof value === "string" ? value : null;
}

export function extractAgentRef(req) {
  const direct = sanitizeAgentRef(req.headers?.["x-agent-ref"]) ?? sanitizeAgentRef(one(req.query?.agent_ref));
  if (direct) return direct;
  return sanitizeAgentRef(parseMarkdownPrefixRequest(req.originalUrl || req.url || "").agentRef);
}

export function attachReferralHeaders(res, ref) {
  res.setHeader("X-Agent-Referral-Program", `${ORIGIN}${PROGRAM_PATH}`);
  // GET /mcp can be served from a shared cache.
  res.vary("X-Agent-Ref");
  if (ref) res.setHeader("X-Agent-Ref-Accepted", ref);
}

function publicRoute(path) {
  if (String(path || "").startsWith("/md/")) return "/md";
  const route = String(path || "").toLowerCase().replace(/\/$/, "");
  return ROUTES.includes(route) ? route : null;
}

function internalHop(req) {
  if (req.headers?.["x-samedaydesk-referral-hop"] !== "1") return false;
  const address = req.socket?.remoteAddress || "";
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function atomic(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" ? value : "";
}

// One private accrual per transaction. The exclusive write keeps a replay
// from crediting a second partner. This balance is not a buyer pack token.
function saveAttribution(dataDir, transaction, route, ref, amount) {
  const directory = join(dataDir, "agent-referrals");
  const credit = BigInt(amount) * BigInt(PROGRAM.partner_terms.gateway_paid_volume_share_bps) / 10_000n;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, `${transaction}.json`), JSON.stringify({
      program: PROGRAM.program, transaction, route, ref,
      settled_usdc_atomic: amount, pack_credit_usdc_atomic: String(credit),
    }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") console.error("agent_referral_write_failed");
  }
}

function resourceDecision(url, route, ref) {
  let resource;
  try {
    resource = new URL(url);
  } catch {
    return false;
  }
  if (publicRoute(resource.pathname) !== route) return false;
  const values = resource.searchParams.getAll("agent_ref");
  if (values.length > 1) return false;
  if (values.length === 0) return Boolean(ref);
  return sanitizeAgentRef(values[0]) === ref;
}

export function createReferralTelemetry({
  dataDir, network = PROGRAM.partner_terms.settlement_network, priceFor = () => null,
} = {}) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const byRoute = Object.fromEntries(ROUTES.map(route => [route, 0]));
  const referrers = new Map();
  const settlements = new Set();
  const totals = {
    md_free_requests: 0, mcp_compact_requests: 0, mcp_full_requests: 0,
    paid_402_challenges: 0, paid_settlements: 0,
    attributed_requests: 0, attributed_settlements: 0,
  };

  function clock() {
    return { started_at: startedAt, uptime_seconds: Math.floor((performance.now() - start) / 1000) };
  }

  function publicId(ref) {
    if (WALLET.test(ref)) return `${ref.slice(0, 6)}...${ref.slice(-4)}`;
    return ref;
  }

  function snapshot() {
    return {
      ...clock(),
      totals: { ...totals, unique_referrers: referrers.size },
      by_route: { ...byRoute },
      top_referrers: [...referrers.values()]
        .sort((a, b) => b.requests - a.requests || b.settlements - a.settlements)
        .slice(0, 10).map(row => ({ ...row })),
    };
  }

  function countRequest(route, method, ref) {
    byRoute[route]++;
    if (method === "POST" && route === "/mcp/compact") totals.mcp_compact_requests++;
    if (method === "POST" && route === "/mcp") totals.mcp_full_requests++;
    if (!ref) return null;
    totals.attributed_requests++;
    const row = referrers.get(ref) ?? { ref: publicId(ref), requests: 0, settlements: 0 };
    row.requests++;
    referrers.delete(ref);
    referrers.set(ref, row);
    if (referrers.size > CAPACITY) referrers.delete(referrers.keys().next().value);
    return row;
  }

  function middleware(req, res, next) {
    if (internalHop(req)) return next();
    const route = publicRoute(req.path);
    if (!route) return next();
    const ref = extractAgentRef(req);
    attachReferralHeaders(res, ref);
    const countable = req.method !== "OPTIONS" && !isPilotQa(req.headers)
      && commerceOriginClass(req, process.env.COMMERCE_INTERNAL_TOKEN, null, false) === "external"
      && (!["/mcp", "/mcp/compact"].includes(route) || req.method === "POST");
    const row = countable ? countRequest(route, req.method, ref) : null;
    const headerRef = sanitizeAgentRef(req.headers["x-agent-ref"]);

    function recordSettlement(reference, chain, amount, matches) {
      if (!countable || network !== PROGRAM.partner_terms.settlement_network || (chain && chain !== network)) return;
      if (!TX.test(String(reference || ""))) return;
      const transaction = String(reference).toLowerCase();
      if (settlements.has(transaction)) return;
      settlements.add(transaction);
      if (settlements.size > CAPACITY) settlements.delete(settlements.values().next().value);
      totals.paid_settlements++;
      const settled = atomic(amount);
      if (!row || !matches || !AMOUNT.test(settled)) return;
      totals.attributed_settlements++;
      row.settlements++;
      if (dataDir) saveAttribution(dataDir, transaction, route, ref, settled);
    }

    // The verified x402 hook carries the settled resource and exact amount.
    // MCP's own tool URI is not one of these HTTP routes, so the outer request counts.
    function observeSettlement(context) {
      try {
        const result = context?.result;
        const requirements = context?.requirements;
        if (!result || result.network !== network) return;
        const asset = usdcTermsForNetwork(network).asset;
        if (String(requirements?.asset || "").toLowerCase() !== asset.toLowerCase()) return;
        const resultAmount = atomic(result.amount);
        const matches = Boolean(headerRef) || route === "/mcp"
          || resourceDecision(context?.paymentPayload?.resource?.url, route, ref);
        recordSettlement(
          result.transaction,
          result.network,
          AMOUNT.test(resultAmount) ? resultAmount : requirements?.amount,
          matches,
        );
      } catch {
        // Referral accounting cannot change a payment that has already settled.
      }
    }

    // MPP binds the request URL into the charge. A loopback bridge reports the
    // fixed route it was allowed to call, with the referrer from this request.
    function observeResponse(response, bridgePath) {
      if (!countable || response.getHeader("x-payment-replay") === "hit") return;
      if (response.statusCode === 402 && (response.getHeader("payment-required")
        || response.getHeader("www-authenticate"))) totals.paid_402_challenges++;
      if (!bridgePath && !response.getHeader("payment-receipt")) return;
      const proof = decodeResponseSettlement(response);
      if (!proof) return;
      recordSettlement(proof.reference, proof.network, proof.amountAtomic || priceFor(bridgePath || route), true);
    }

    req.agentReferral = { observeSettlement, observeResponse };
    res.once("finish", () => {
      const targetRead = route === "/md" && req.path.startsWith("/md/") && req.path.length > "/md/".length;
      if (countable && targetRead && req.method === "GET" && res.statusCode === 200) totals.md_free_requests++;
      observeResponse(res);
    });
    return next();
  }

  function mount(app) {
    app.use(middleware);
    app.get("/health", (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({ status: "ok", service: "samedaydesk-x402-gateway", ...clock() });
    });
    app.get(PROGRAM_PATH, (_req, res) => {
      res.set("Cache-Control", "public, max-age=300");
      res.json(PROGRAM);
    });
    app.get(METRICS_PATH, (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json(snapshot());
    });
  }
  return { mount, snapshot };
}
