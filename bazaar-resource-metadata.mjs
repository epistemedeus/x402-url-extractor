import { isValidIconUrl } from "@x402/extensions";

const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
export const BAZAAR_SERVICE_ICON_URL = "https://samedaydesk.com/favicon.svg";

export const BAZAAR_RESOURCE_METADATA = Object.freeze({
  "/extract": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["web", "web-extraction", "clean-text", "llm-ready", "structured-json"]),
  }),
  "/extract/batch": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["web", "batch-extract", "structured-json", "multi-url", "bounded-attempt"]),
  }),
  "/lockfile-pin-delta": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["lockfile", "npm", "pin-delta", "dependency-diff", "sbom"]),
  }),
  "/read": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["web", "webpage-to-markdown", "llm-context", "clean-text", "url-reader"]),
  }),
  "/scan": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["github", "repository-security", "supply-chain", "skill-scan", "pre-install"]),
  }),
  "/schemaforge": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["json-ld", "schema-org", "structured-data", "business-website", "ai-search"]),
  }),
  "/enrich": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["company-enrichment", "domain-research", "firmographics", "dns-email", "tech-stack"]),
  }),
  "/wallet-enrich": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["evm-wallet", "contract-profile", "base", "token-holdings", "onchain"]),
  }),
  "/deep-audit": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["ai-search-readiness", "website-audit", "structured-data", "company-data", "geo"]),
  }),
  "/defi/morpho-position": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["morpho", "borrower-risk", "ltv", "health-factor", "price-shock"]),
  }),
  "/defi/morpho-protection": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["morpho", "loan-protection", "repay-plan", "collateral", "health-factor"]),
  }),
  "/defi/morpho-market-underwrite": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["morpho", "market-risk", "underwriting", "liquidity", "bad-debt"]),
  }),
  "/defi/morpho-preliquidation-replay": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["morpho", "preliquidation", "transaction-replay", "incentive", "gas"]),
  }),
  "/work/opportunity-preflight": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["agent-work", "opportunity", "expected-value", "bounty", "preflight"]),
  }),
  "/distribution/agent-discoverability-audit": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["x402", "agent-discovery", "rank-audit", "stale-price", "api-discoverability"]),
  }),
  "/commerce/payment-offer-preflight": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["x402", "mpp", "payment-preflight", "buyer-safety", "offer-parity"]),
  }),
  "/commerce/seller-integrity-audit": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["x402", "mpp", "seller-ci", "response-contract", "machine-buyability"]),
  }),
  "/commerce/contract-qualified-search": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["agent-search", "x402", "mpp", "response-contract", "buyer-safety"]),
  }),
  "/distribution/agent-surface-budget-audit": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["mcp", "openapi", "context-budget", "tool-discovery", "agent-finops"]),
  }),
  "/commerce/settlement-proof": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["x402", "settlement-proof", "base", "usdc", "reconciliation"]),
  }),
  "/chain/transaction-receipt": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["transaction-receipt", "ethereum", "base", "erc20", "gas"]),
  }),
  "/chain/solana-transaction-receipt": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["transaction-receipt", "solana", "spl-token", "usdc", "settlement"]),
  }),
  "/security/wallet-policy-conformance": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["wallet-policy", "delegated-signer", "conformance", "agent-safety", "execution-shape"]),
  }),
  "/security/stateful-wallet-policy-conformance": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["wallet-policy", "spend-cap", "stateful-policy", "concurrency", "agent-safety"]),
  }),
  "/data/careers-board": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["careers", "job-board", "coverage", "ashby", "workday"]),
  }),
  "/conformance/sep2127-audit": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["sep-2127", "mcp", "ai-catalog", "erc-8004", "conformance"]),
  }),
  "/conformance/x402-budget-audit": Object.freeze({
    serviceName: "SameDayDesk",
    tags: Object.freeze(["x402", "mpp", "header-budget", "bazaar", "conformance"]),
  }),
});

export function validateBazaarResourceMetadata(metadata = BAZAAR_RESOURCE_METADATA) {
  const errors = [];
  if (!isValidIconUrl(BAZAAR_SERVICE_ICON_URL)) errors.push("invalid service iconUrl");
  for (const [route, entry] of Object.entries(metadata)) {
    if (!/^\/[^?#]+$/.test(route)) errors.push(`${route}: invalid route`);
    const serviceName = entry?.serviceName;
    if (typeof serviceName !== "string" || serviceName.length < 1 || serviceName.length > 32 || !PRINTABLE_ASCII.test(serviceName)) {
      errors.push(`${route}: invalid serviceName`);
    }
    if (!Array.isArray(entry?.tags) || entry.tags.length < 1 || entry.tags.length > 5) {
      errors.push(`${route}: invalid tag count`);
      continue;
    }
    if (new Set(entry.tags.map((tag) => String(tag).toLowerCase())).size !== entry.tags.length) errors.push(`${route}: duplicate tag`);
    for (const tag of entry.tags) {
      if (typeof tag !== "string" || tag.length < 1 || tag.length > 32 || !PRINTABLE_ASCII.test(tag)) {
        errors.push(`${route}: invalid tag`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export function bazaarResourceMetadataFor(route) {
  const entry = BAZAAR_RESOURCE_METADATA[route];
  if (!entry) throw new Error(`Missing Bazaar resource metadata for ${route}`);
  return {
    serviceName: entry.serviceName,
    tags: [...entry.tags],
    iconUrl: BAZAAR_SERVICE_ICON_URL,
  };
}
