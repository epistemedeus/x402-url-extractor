import { EXTRACT_EXCERPT_OPTION_DESCRIPTION } from "./extract-excerpt-budget.mjs";

// Buyer-search copy for the four revenue routes. Public strings stay plain
// ASCII: no em dash, no en dash, and no internal codenames.

export const READ_PRICE_USD = "$0.05";
export const EXTRACT_PRICE_USD = "$0.05";
export const ENRICH_PRICE_USD = "$0.25";
const LEGACY_ENRICH_PRICE_OVERRIDES = new Set(["$0.05", "0.05"]);

// Railway still sets ENRICH_PRICE="$0.05", the pre-#323 default. That stale
// value must not win over the buyer price. Any other explicit override stays.
export function resolveCanonicalEnrichPrice(envValue, canonical = ENRICH_PRICE_USD) {
  const value = typeof envValue === "string" ? envValue.trim() : "";
  if (!value || LEGACY_ENRICH_PRICE_OVERRIDES.has(value)) return canonical;
  return value;
}
export const CREDIT_PACK_PRICE_USD = "$5.00";

export const READ_AMOUNT_ATOMIC = "50000";
export const EXTRACT_AMOUNT_ATOMIC = "50000";
export const ENRICH_AMOUNT_ATOMIC = "250000";
export const CREDIT_PACK_AMOUNT_ATOMIC = "5000000";

export const READ_TAGS = Object.freeze(["web", "markdown", "read", "extract", "agent"]);
export const EXTRACT_TAGS = Object.freeze(["web", "extract", "markdown", "json-ld", "scrape"]);
export const ENRICH_TAGS = Object.freeze(["company", "enrich", "domain", "b2b", "research"]);
export const CREDIT_PACK_TAGS = Object.freeze(["credits", "web", "markdown", "extract", "prepaid"]);

export const READ_HEADER_DESCRIPTION = "Fetch any public web page as clean LLM-ready Markdown from one URL. Returns bounded readable text, source status, and truncation details without JavaScript.";
export const READ_BUYER_DESCRIPTION = "Fetch any public web page as clean LLM-ready Markdown. Bounded no-JavaScript HTTP capture with source status, headings, links, and truncation. Missing discussion text is not proof of absence.";
export const EXTRACT_BUYER_DESCRIPTION = `Extract structured text, JSON-LD, headings, links, prices, and emails from any public URL. No JavaScript; 12-second timeout; 3 MB cap. Check ok, sourceOk, status, error, and capture. Set textExcerptLimitChars to adjust the excerpt. ${EXTRACT_EXCERPT_OPTION_DESCRIPTION} Use /read for Markdown.`;
export const ENRICH_BUYER_DESCRIPTION = "Enrich any company domain into a structured card: identity, tech stack, contact surface, DNS, and AI readiness. Public web only: keywords, social profiles, email infrastructure, and a readiness score. No account, API key, or subscription.";
export const ENRICH_QUOTE_DESCRIPTION = "Enrich any company domain into a structured card: identity, tech stack, contact surface, DNS, and AI readiness.";

export const CREDIT_PACK_PATH = "/credits/pack-100";
export const CREDIT_PACK_BALANCE_PATH = "/credits/balance";
export const CREDIT_PACK_SKU = "credits_pack_100";
export const CREDIT_PACK_CALLS = 100;
export const CREDIT_PACK_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const CREDIT_USAGE_HEADER = "X-Credit-Token";
export const CREDIT_REMAINING_HEADER = "X-Credits-Remaining";
export const CREDIT_ALLOWED_ROUTES = Object.freeze(["/read", "/extract"]);
export const CREDIT_PACK_DESCRIPTION = "100 page reads or structured extracts for $5 USDC (50% savings vs per-call). Redeem on /read and /extract with the X-Credit-Token header before the paywall. Balance at /credits/balance. The pack covers 100 calls and expires 90 days after purchase.";

export const REVENUE_ROUTES = Object.freeze([
  Object.freeze({
    route: "/read",
    method: "GET",
    priceUsd: READ_PRICE_USD,
    priceAtomicUsdc: READ_AMOUNT_ATOMIC,
    description: READ_BUYER_DESCRIPTION,
    headerDescription: READ_HEADER_DESCRIPTION,
    descriptionPrefix: "Fetch any public web page as clean LLM-ready Markdown",
    tags: READ_TAGS,
  }),
  Object.freeze({
    route: "/extract",
    method: "GET",
    priceUsd: EXTRACT_PRICE_USD,
    priceAtomicUsdc: EXTRACT_AMOUNT_ATOMIC,
    description: EXTRACT_BUYER_DESCRIPTION,
    descriptionPrefix: "Extract structured text, JSON-LD, headings, links, prices, and emails from any public URL",
    tags: EXTRACT_TAGS,
  }),
  Object.freeze({
    route: "/enrich",
    method: "GET",
    priceUsd: ENRICH_PRICE_USD,
    priceAtomicUsdc: ENRICH_AMOUNT_ATOMIC,
    description: ENRICH_BUYER_DESCRIPTION,
    descriptionPrefix: "Enrich any company domain into a structured card: identity, tech stack, contact surface, DNS, and AI readiness",
    tags: ENRICH_TAGS,
  }),
  Object.freeze({
    route: CREDIT_PACK_PATH,
    method: "GET",
    sku: CREDIT_PACK_SKU,
    priceUsd: CREDIT_PACK_PRICE_USD,
    priceAtomicUsdc: CREDIT_PACK_AMOUNT_ATOMIC,
    description: CREDIT_PACK_DESCRIPTION,
    descriptionPrefix: "100 page reads or structured extracts for $5 USDC (50% savings vs per-call)",
    tags: CREDIT_PACK_TAGS,
  }),
]);
