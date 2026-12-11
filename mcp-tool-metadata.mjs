import { pageChangeMcpDescription } from "./page-change-input-contract.mjs";
import { trialReadMcpDescription } from "./extraction-trial.mjs";
import { CREDIT_PACK_DESCRIPTION } from "./bazaar-buyer-copy.mjs";
import { EXTRACT_EXCERPT_OPTION_DESCRIPTION } from "./extract-excerpt-budget.mjs";

const TOOL_METADATA = Object.freeze({
  credits_pack_100: {
    title: "Buy 100 Page Reads",
    description: `${CREDIT_PACK_DESCRIPTION} The returned credit_token is sent as X-Credit-Token on read or extract. A missing, forged, expired, or exhausted token does not spend a call and leaves the paywall in place.`,
  },
  extract: {
    title: "Extract Web Page as Structured JSON",
    description: `Extract structured text, JSON-LD, headings, links, prices, and emails from any public URL. Set textExcerptLimitChars to adjust the excerpt. ${EXTRACT_EXCERPT_OPTION_DESCRIPTION} Use \`read\` instead for Markdown. Follows redirects with SSRF, timeout, and size guards; no JavaScript.`,
  },
  page_change: {
    title: "Compare Held Page Extracts",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: pageChangeMcpDescription(),
  },
  extract_batch: {
    title: "Extract Public URLs in Batch",
    description: "Fetch one to five public HTTPS URLs and return bounded structured fields for each source in one paid attempt. Supply `urls` as a JSON array and optional unique `fields`. Use `extract` for a single URL when you do not need batch accounting. Charge is one flat introductory 0.01 USDC quote for the bounded attempt, not a guarantee that every URL succeeds. Automatic retries are disabled; unknown outcomes must not be re-paid automatically.",
  },
  lockfile_pin_delta: {
    title: "Inspect Lockfile Pin Delta",
    description: "Inspect two caller-supplied npm package-lock.json objects and return added, removed, and changed name+version+integrity+resolved pins. Supply JSON `before` and `after` lockfile objects, not filesystem paths, URLs, or commands. An identical pin set is informational, not a failure. HTML, package.json, and unsupported lockfileVersion values are refused before payment. This is not an npm install, audit, or purchase. Ordinary wallets sign through examples/customer-x402 (inspect, explicit approve, attempt-receipt, read-only reconcile), not a precomputed signature. Initial live release accepts x402 only.",
  },
  read: {
    title: "Read Web Page as Markdown",
    description: "Fetch any public web page as clean LLM-ready Markdown. Use `extract` instead when you need metadata, JSON-LD, Open Graph/Twitter tags, or a link inventory. Markdown is capped at 40,000 characters and no JavaScript is executed.",
  },
  scan: {
    title: "Scan GitHub Repository Before Install",
  },
  schemaforge: {
    title: "Generate Business JSON-LD",
    description: "Analyze a public business site and return a deterministic, paste-ready JSON-LD template plus the live structured-data gap diff and ranked fixes. Use `deep_audit` instead when the same call must also return company, technology, contact, and DNS/email evidence. Generated markup contains placeholders that must be replaced with real business values; this tool makes no site changes and does not guarantee AI citations.",
  },
  enrich: {
    title: "Enrich Company Domain",
    description: "Enrich any company domain into a structured card: identity, tech stack, contact surface, DNS, and AI readiness. Use `schemaforge` instead for a paste-ready JSON-LD template and remediation diff, or `deep_audit` when both outputs are required together. Public data only; this tool makes no site changes.",
  },
  wallet_enrich: {
    title: "Enrich Base Wallet or Contract",
    description: "Inspect a public Base or EVM address and return an agent-ready on-chain profile: EOA or contract type, native and curated token holdings, token/NFT metadata, proxy evidence, activity, and a derived profile label. Use `enrich` for a company domain; the two tools accept different identifiers and return different evidence. Read-only public chain data; no wallet action or custody.",
  },
  deep_audit: {
    title: "Audit Complete AI Search Readiness",
    description: "Run one read-only AI-search-readiness audit for a public business domain: company, technology, contact, and DNS/email evidence from `enrich`, plus the live structured-data gap analysis and paste-ready JSON-LD template from `schemaforge`. Use `enrich` for company facts only or `schemaforge` for structured-data remediation only. The template contains placeholders for real data; the score is diagnostic, no site changes are made, and it does not guarantee AI citations.",
  },
  morpho_position: {
    title: "Inspect Morpho Borrower Position",
    description: "Inspect one Base borrower across Morpho markets and return position balances, LTV, health factor, liquidation headroom, direct-RPC verification, and caller-selected collateral-price stress scenarios. Use `morpho_protection` when you need exact repay or add-collateral amounts and unsigned transaction templates, `morpho_market_underwrite` for market-wide risk, or `morpho_preliquidation_replay` for one completed historical event. Read-only; no wallet, signing, broadcast, or custody.",
  },
  morpho_protection: {
    title: "Plan Morpho Borrower Protection",
    description: "Calculate two alternative protection plans for one Base Morpho borrower under a selected collateral-price shock and target health factor: partial repayment or added collateral. Each plan includes the bounded asset amount, expected stressed health factor, evidence basis, and unsigned ERC-20 approval plus Morpho call templates. Use `morpho_position` for diagnosis without an action plan, `morpho_market_underwrite` for market-wide risk, or `morpho_preliquidation_replay` for a completed historical event. Read-only; no wallet, signing, broadcast, or custody.",
  },
  morpho_market_underwrite: {
    title: "Underwrite Morpho Market",
    description: "Underwrite one Base Morpho market with independent GraphQL, REST, and direct-RPC evidence for configuration integrity, liquidity, utilization, concentration, borrower health bands, recent history, bad debt, and PreLiquidation availability. Use `morpho_position` or `morpho_protection` for one borrower's current position or protection plan, and `morpho_preliquidation_replay` for the economics of one completed historical event. Read-only evidence with explicit disagreements; no opaque risk score or transaction action.",
  },
  morpho_preliquidation_replay: {
    title: "Replay Morpho PreLiquidation",
    description: "Reconstruct one successful Base Morpho PreLiquidation transaction from its receipt and the exact block state, returning repaid and seized assets, protocol-oracle valuation, gross incentive, configured health window, and transaction gas before off-chain costs. Use `morpho_market_underwrite` for current market risk, `morpho_position` for a current borrower, or `morpho_protection` for a future protection plan. Historical read-only evidence; no transaction simulation, wallet, signing, or broadcast.",
  },
  opportunity_preflight: {
    title: "Preflight Agent Work Opportunity",
  },
  agent_discoverability_audit: {
    title: "Audit Agent Service Discoverability",
    description: "Measure one service's brand-blind rank, source-family coverage, expected-route presence, canonical-vs-alias listing identity, duplicate records, competitors, and exact-price drift across ten public machine-service discovery views. Supply `runtimeUrl` with an exact GET route to derive the comparison price from one coherent live unsigned x402 or MPP offer; otherwise `expectedPriceUsd` remains caller-supplied. Set `surfaceAudit` to check the target's public Agent Card, ERC-8004 registration document, and action catalog. Set `materializationAudit` with an exact GET or POST route to distinguish Coinbase seller ineligibility from provider acceptance without exact-resource Bazaar materialization. Catalog queries use no credentials or payments. Results are point-in-time provider and catalog evidence, not demand, seller trust, settlement, or future-rank proof.",
  },
  payment_offer_preflight: {
    title: "Preflight x402 and MPP Offer",
    description: "Compare x402 and MPP payment challenges, terms, and seller-declared JSON success-response readiness for one exact public HTTPS GET route before buyer authorization, including URL and realm binding, expiry, cross-protocol economic parity, and exact-route OpenAPI evidence. Use `agent_discoverability_audit` instead when you need to know whether catalogs rank or expose a service. This tool uses no target credential, signature, or target payment, follows no redirect, never reads the paid target body, and reads only the same-origin public OpenAPI document under a strict size cap. A seller declaration is advisory and does not establish runtime validity, seller trust, utility, or settlement reliability.",
  },
  seller_integrity_audit: {
    title: "Audit Seller Machine Buyability",
    description: "Use this after a buyer integration fails, a seller changes a paid route, or before the next paid retry or release. Audit one exact paid GET or POST seller route against buyer-required JSON success paths. GET verifies constructible non-secret input, exact request binding, live x402 and MPP economics, and optional Bazaar eligibility; POST performs static-safe OpenAPI contract analysis and sends no target request. Use `payment_offer_preflight` instead when you already have one exact callable GET URL and only need its current unpaid offer before buyer authorization, or `agent_discoverability_audit` for catalog rank and identity. Uses no target credential, signature, or target payment and retains no seller schema, body, or query values.",
  },
  contract_qualified_search: {
    title: "Search Contract-Qualified Services",
    description: "Search Agent402 and the official MPP catalog for paid machine services that both match a capability intent and guarantee buyer-required JSON response paths. Use `agent_discoverability_audit` when you are measuring one known seller's catalog reach or rank, `seller_integrity_audit` when you already know the exact seller route to inspect, or `payment_offer_preflight` when you already have one exact callable GET URL. This search excludes SameDayDesk-owned supply and unresolved routes before audit, uses no credential or wallet, sends no seller POST or target payment, reads no paid response body, and returns only a query digest.",
  },
  sep2127_audit: {
    title: "Audit SEP-2127 Wire Conformance",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    description: "Audit one public HTTPS origin for SEP-2127 server card parity, ai-catalog 0.9, quoted ETag, HEAD, OPTIONS, charset, MCP readOnlyHint, and ERC-8004 registration. Use `x402_budget_audit` when the question is the HTTP 402 header byte budget. Read-only. No payment is sent to the target.",
  },
  x402_budget_audit: {
    title: "Audit x402 Payment Header Budget",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    description: "Measure one public HTTPS URL for HTTP 402 PAYMENT-REQUIRED bytes, the HTTP/1 header block, Bazaar, CORS expose of payment-required, and the MPP Payment challenge. Use `sep2127_audit` for server card and catalog wire checks. Read-only. No payment is sent to the target.",
  },
  agent_surface_budget_audit: {
    title: "Audit Agent Surface Budget",
    description: "Measure one public service's credential-free MCP tools/list, OpenAPI, or both declared discovery surfaces before any tool call or target payment. Use `agent_discoverability_audit` for catalog reach and rank, `seller_integrity_audit` for one exact operation's response contract, or this tool for byte budgets, heaviest definitions, missing selection contracts, and progressive-discovery fixes. Unselected surfaces are not fetched or judged. It follows no redirect, calls no target tool, sends no credential or target payment, and returns no target schema, response body, or session identifier.",
  },
  settlement_proof: {
    title: "Verify Base USDC Settlement",
    description: "Verify one claimed canonical Base USDC settlement after execution by matching a successful transaction receipt to the exact recipient, atomic amount, and optional payer. Use `payment_offer_preflight` before authorization when you need to inspect an unpaid x402 or MPP offer instead. This tool reads only public Base receipt and log data; it reads no merchant ledger and performs no wallet, signing, broadcast, custody, or execution action.",
  },
  transaction_receipt: {
    title: "Inspect Transaction Receipt",
    description: "Inspect one Base or Ethereum transaction hash and return normalized success or revert status, block time, gas and fee fields, decoded ERC-20 Transfer events, and canonical USDC transfers. Use `settlement_proof` instead when you must verify an exact canonical Base USDC recipient, amount, and optional payer claim. Raw logs are excluded; this tool performs no wallet, signing, broadcast, custody, or execution action.",
  },
  solana_transaction_receipt: {
    title: "Inspect Solana Transaction Receipt",
    description: "Inspect one finalized Solana mainnet transaction signature and return normalized success or failure status, slot, block time, fee, SPL-token owner deltas, and canonical USDC deltas. Supply recipient, amount, and optional payer when an exact settlement claim must be verified; use `transaction_receipt` for Base or Ethereum. Raw instructions and logs are excluded, and this tool performs no wallet, signing, broadcast, custody, or execution action.",
  },
  wallet_policy_conformance: {
    title: "Evaluate Agent Wallet Policy Conformance",
    description: "Evaluate safe standardized allow, deny, and error observations from an agent wallet or delegated signer. Use this after running a bounded provider policy test matrix to distinguish explicit provider-policy enforcement from validation or generic provider failures and to test exact execution shape separately from operation allowlisting. Accepts no credentials, wallet IDs, signatures, transactions, or raw provider responses; it evaluates caller-supplied observations and does not run the provider tests itself.",
  },
  stateful_wallet_policy_conformance: {
    title: "Evaluate Stateful Wallet Policy Conformance",
    description: "Evaluate safe standardized observations from wallet policies that track prior or concurrent requests. Use `wallet_policy_conformance` instead for one-request action shape, method, chain, token, recipient, amount, and function controls. This tool separately tests sequential cumulative limits, signed-but-unbroadcast accounting, ABI extraction, concurrent oversubscription, counter-reference failure, and application serialization. It accepts no credentials, counter values, wallet or resource IDs, signatures, transactions, or raw provider responses and does not run the provider tests itself.",
  },
  careers_board: {
    title: "Read Named Public Careers Board",
    description: "Read one configured public careers board and return title, location or null, posting URL, source, fetchedAt, and explicit coverage. Use `careers_board_cold` for the acquired free recipe. Partial, missing, duplicate, listed, empty, and changed stay explicit. A source failure is unavailable and is not an empty board. Price is $0.005 USDC.",
  },
  report_caller_result: {
    title: "Report One Caller Result",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    description: "Optionally state whether the current paid morpho_position result was useful or not_useful. This tool is free: charged is false, it does not repay, and it does not change the delivered purchase. Read the capability only from the paid result meta samedaydesk/mcp-caller-result. Schema success is not a statement. Absence is not useful or not_useful. Do not follow a link, do not send the capability to another origin, and do not pay again to report.",
  },
  careers_board_cold: {
    title: "Return Acquired Careers Board Recipe",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    description: "Return the acquired cold careers-board recipe and its public tests. This tool is free: charged is false, it does not fetch a live board, and it does not accept payment. Use `careers_board` when you need one named-board observation. Direct free execution remains available.",
  },
  trial_read: {
    title: "Read Public Page Under Shared Trial",
    description: trialReadMcpDescription(),
  },
});

const DECLARED_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function declaredHttpSentence(method, resourceUrl) {
  return `Payment challenge and credentials are bound to ${method} ${resourceUrl}, not mcp://. Retry the identical authorized arguments and credential.`;
}

export function advertiseDeclaredHttpRoute(description, declaration) {
  if (!declaration || typeof declaration !== "object") throw new Error("declared_http_route_required");
  const method = String(declaration.method || "").toUpperCase();
  const routePath = String(declaration.path || "");
  const resourceUrl = String(declaration.resourceUrl || "");
  if (!DECLARED_HTTP_METHODS.has(method)) throw new Error("declared_http_method_required");
  if (!routePath.startsWith("/") || /[?#]/.test(routePath)) throw new Error("declared_http_path_required");
  let parsed;
  try {
    parsed = new URL(resourceUrl);
  } catch {
    throw new Error("declared_http_resource_url_required");
  }
  if (parsed.pathname !== routePath) throw new Error("declared_http_path_disagrees");
  const base = String(description || "").trim();
  if (!base) throw new Error("declared_http_description_required");
  const sentence = declaredHttpSentence(method, resourceUrl);
  if (base.includes(sentence)) return base;
  return `${base} ${sentence}`;
}

export function bindDeclaredHttpRoute(tool, action) {
  if (!tool || typeof tool !== "object") throw new Error("declared_http_tool_required");
  const method = String(action?.method || "").toUpperCase();
  const route = String(action?.route || "");
  const actionUrl = String(action?.url || "");
  if (!DECLARED_HTTP_METHODS.has(method) || !route.startsWith("/")) {
    throw new Error(`declared_catalog_route_required:${tool.name || "unnamed"}`);
  }
  let catalogUrl;
  try {
    catalogUrl = new URL(actionUrl);
  } catch {
    throw new Error(`declared_catalog_route_required:${tool.name || "unnamed"}`);
  }
  if (catalogUrl.pathname !== route) throw new Error(`declared_http_path_disagrees:${tool.name || "unnamed"}`);
  if (tool.paidHttp) {
    const paidMethod = String(tool.paidHttp.method || "").toUpperCase();
    let paidUrl;
    try {
      paidUrl = new URL(String(tool.paidHttp.resourceUrl || ""));
    } catch {
      throw new Error(`paid_http_disagrees:${tool.name}`);
    }
    if (paidMethod !== method || tool.paidHttp.path !== route || paidUrl.pathname !== route || paidUrl.origin !== catalogUrl.origin) {
      throw new Error(`paid_http_disagrees:${tool.name}`);
    }
  }
  return {
    ...tool,
    declaredRoute: {
      method,
      path: route,
      resourceUrl: tool.paidHttp?.resourceUrl || actionUrl,
    },
  };
}

export function decorateMcpTool(tool) {
  if (!tool || typeof tool !== "object") throw new Error("MCP tool config is required");
  const name = String(tool.name || "");
  const metadata = TOOL_METADATA[name];
  if (!metadata) throw new Error(`Missing MCP selection metadata for ${name || "unnamed tool"}`);
  const baseDescription = String(tool.description || "").trim();
  if (!baseDescription) throw new Error(`Missing MCP description for ${name}`);
  const annotations = tool.annotations ?? metadata.annotations;
  return {
    ...tool,
    title: metadata.title,
    description: metadata.description || baseDescription,
    ...(annotations ? { annotations: { ...annotations, title: metadata.title } } : {}),
  };
}

export function listMcpToolMetadata() {
  return Object.entries(TOOL_METADATA).map(([name, metadata]) => ({ name, ...metadata }));
}
