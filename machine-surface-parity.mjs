/**
 * Declarative inclusion policy for paid machine surfaces.
 *
 * Canonical paid actions (RESOURCES / action catalog) belong on OpenAPI,
 * x402, MCP, A2A, the free action catalog, and llms.txt. A route whose
 * catalog paymentProtocols are x402-only is killed from MPP OpenAPI.
 *
 * The Circle Gateway path is an alternate settlement rail for the same
 * payment-offer-preflight product. It belongs on OpenAPI, the x402 manifest
 * as an alternate item, and llms.txt with same-product wording. It is killed
 * from MCP, A2A route skills, the free catalog actions array, and MPP OpenAPI
 * because those surfaces would advertise a distinct x402+MPP buyable action.
 */

import { renderCallerResultClientGuide } from "./caller-result-client-entry.mjs";
import { renderFreePageCompareLlmsSection } from "./page-change-free-surface.mjs";
import { renderSellerPreviewGuide } from "./seller-preview-guide.mjs";

export const GLAMA_CONNECTOR_URL = "https://glama.ai/mcp/connectors/io.github.epistemedeus/x402-data-gateway";
const GLAMA_CONNECTOR_DISCOVERY_LINE = `- [Glama MCP Connector](${GLAMA_CONNECTOR_URL}): Public connector page for the SameDayDesk machine commerce gateway.`;

export function omitGlamaConnectorDiscoveryLine(text) {
  return String(text).replace(`${GLAMA_CONNECTOR_DISCOVERY_LINE}\n`, "");
}

export const CIRCLE_ALTERNATE_KIND = "circle-alternate";

export const SURFACE_POLICY = Object.freeze({
  canonical: Object.freeze({
    openapi: "include",
    mppOpenapi: "include",
    x402Manifest: "include",
    mcp: "include",
    a2a: "include",
    actionCatalog: "include",
    llms: "include",
  }),
  [CIRCLE_ALTERNATE_KIND]: Object.freeze({
    openapi: "include",
    mppOpenapi: "kill",
    x402Manifest: "include",
    mcp: "kill",
    a2a: "kill",
    actionCatalog: "kill",
    llms: "include",
  }),
});

export const CIRCLE_KILLED_SURFACES = Object.freeze(
  Object.entries(SURFACE_POLICY[CIRCLE_ALTERNATE_KIND])
    .filter(([, decision]) => decision === "kill")
    .map(([surface]) => surface),
);

function fail(message) {
  throw new Error(`Machine surface parity invalid: ${message}`);
}

function flatten(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

export function mcpToolNameForRoute(route) {
  if (route === "/extract/batch") return "extract_batch";
  if (route === "/credits/pack-100") return "credits_pack_100";
  const segment = String(route || "").split("/").filter(Boolean).at(-1);
  if (!segment) throw new Error(`cannot derive MCP tool name from ${route || "empty route"}`);
  return segment.replaceAll("-", "_");
}

export function formatLlmsPrice(priceAtomicUsdc) {
  const atomic = String(priceAtomicUsdc ?? "");
  if (!/^[1-9][0-9]*$/.test(atomic)) throw new Error(`invalid atomic price: ${priceAtomicUsdc}`);
  const padded = atomic.padStart(7, "0");
  const whole = padded.slice(0, -6).replace(/^0+(?=\d)/, "") || "0";
  let fraction = padded.slice(-6).replace(/0+$/, "");
  if (fraction.length === 1) fraction += "0";
  return fraction ? `$${whole}.${fraction}` : `$${whole}`;
}

export function parseLlmsPaidRoutes(text) {
  const routes = [];
  let endpoints = true; // Also accept a standalone endpoint-list fragment.
  for (const line of String(text || "").split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      endpoints = line.trim() === "## Endpoints";
      continue;
    }
    if (!endpoints) continue;
    const match = /^\s*-\s*\[([^\]]+)\]\((https:[^)]+)\)/.exec(line);
    if (!match) continue;
    const url = new URL(match[2]);
    const label = match[1].trim();
    const method = /^POST\b/i.test(label) || /:\s*POST\b/i.test(line) || /\bPOST\b/.test(label)
      ? "POST"
      : "GET";
    const price = /\$([0-9]+(?:\.[0-9]+)?)\s*USDC/.exec(line)?.[1] || null;
    routes.push({
      method,
      route: url.pathname,
      url: url.href,
      price,
      line,
      sameProduct: /same (?:payment-offer )?preflight product/i.test(line),
    });
  }
  return routes;
}

function llmsLine({ origin, method, route, priceAtomicUsdc, description }) {
  const pathLabel = method === "POST" ? `POST ${route}` : route;
  const body = method === "POST" && !/^POST\b/i.test(description)
    ? `POST ${description}`
    : description;
  return `- [${pathLabel}](${origin}${route}): ${formatLlmsPrice(priceAtomicUsdc)} USDC - ${flatten(body)}`;
}

export function renderLlmsTxt({
  origin,
  facilitator,
  payTo,
  actions,
  alternate = null,
  buyerPolicyRelease,
  purchaseEvidencePath,
  freeRecipes = [],
  callerResultClient = null,
  extractionTrialDiscovery = null,
  apiCatalogUrl = null,
  sellerAuditSampleUrl = null,
  freePageCompare = false,
  keylessTrial = "",
  compactMcpUrl = "",
} = {}) {
  if (!origin || !facilitator || !payTo) fail("origin, facilitator, and payTo are required");
  if (!Array.isArray(actions) || actions.length === 0) fail("actions are required");
  const publicOrigin = new URL(origin).origin;
  const mppAvailable = actions.some((action) => action.paymentProtocols?.includes("mpp"));
  const lines = actions.map((action) => llmsLine({
    origin: publicOrigin,
    method: String(action.method || "GET").toUpperCase(),
    route: action.route,
    priceAtomicUsdc: action.priceAtomicUsdc,
    description: action.description,
  }));
  if (alternate) {
    lines.push(llmsLine({
      origin: publicOrigin,
      method: "GET",
      route: alternate.route,
      priceAtomicUsdc: alternate.priceAtomicUsdc,
      description: "the same payment-offer preflight product through Circle Gateway x402 Nanopayments, with gasless buyer authorization and batched USDC settlement.",
    }));
  }
  const freeLines = (Array.isArray(freeRecipes) ? freeRecipes : []).map((recipe) => {
    if (recipe?.charged !== false) fail(`free recipe ${recipe?.route || "unknown"} must set charged false`);
    return `- ${String(recipe.method || "POST").toUpperCase()} ${recipe.route} (charged: false). ${flatten(recipe.description)}`;
  });
  const freeSection = freeLines.length ? `\n## Free recipes\n${freeLines.join("\n")}\n` : "\n";
  const compareSection = freePageCompare ? renderFreePageCompareLlmsSection(publicOrigin) : "";
  const callerGuide = renderCallerResultClientGuide(callerResultClient);
  const previewGuide = renderSellerPreviewGuide(publicOrigin, actions);
  const keylessSection = keylessTrial ? `\n## Keyless trial\n${String(keylessTrial).trim()}\n\n` : "";
  return `# SameDayDesk machine commerce gateway

> Machine-discoverable HTTP capabilities settle USDC on Base through ${mppAvailable ? "x402 or native MPP Payment authentication on eligible actions" : "x402"}.${alternate ? " Payment-offer preflight also has a Circle Gateway x402 path for gasless batched USDC Nanopayments." : ""} MCP remains Base x402-gated. No account or subscription is required. Current standard facilitator: ${facilitator}. payTo ${payTo}.

## Endpoints
${lines.join("\n")}
${freeSection}${compareSection}${previewGuide ? `${previewGuide}\n` : ""}${keylessSection}## How to pay
1. GET an endpoint such as ${publicOrigin}/enrich?domain=stripe.com. Inspect its HTTP 402 for the currently available payment protocols.
2. For x402, use PAYMENT-REQUIRED with an x402 v2 client and replay with PAYMENT-SIGNATURE. A successful response carries PAYMENT-RESPONSE.
${mppAvailable ? "3. For an action advertising MPP, use WWW-Authenticate: Payment with an mppx EVM charge client and replay with Authorization: Payment. A successful response carries Payment-Receipt." : "3. Select x402 from the current action catalog."}
${alternate ? "4. The Circle Gateway route advertises GatewayWalletBatched x402 requirements and settles the same quoted amount into the seller's Gateway balance." : "4. Use the selected action’s advertised settlement route."}
5. Runtime payment challenges are authoritative. Enforce the chosen scheme, network, amount, and recipient before signing.

## Discovery
${extractionTrialDiscovery ? `- Walletless extraction trial contract (current availability, request and limits): ${extractionTrialDiscovery}\n` : ""}${apiCatalogUrl ? `- [API catalog](${apiCatalogUrl}): Canonical registry of machine interfaces.\n` : ""}- [OpenAPI](${publicOrigin}/openapi.json): Request parameters and response schemas.
${GLAMA_CONNECTOR_DISCOVERY_LINE}
${compactMcpUrl ? `- [Compact MCP](${compactMcpUrl}): POST /mcp/compact exposes search_endpoints, describe_endpoint, and call_endpoint. Empty search lists read, extract, and enrich with live USDC prices, keyless /try routes, and the $5 pack at /credits/pack-100. call_endpoint stays on this gateway, does not follow redirects, and does not sign or spend.\n` : ""}${sellerAuditSampleUrl ? `- [Seller integrity audit example result](${sellerAuditSampleUrl}): Free synthetic JSON. This read does not run an audit or require payment.\n` : ""}- x402 manifest: ${publicOrigin}/.well-known/x402
- Skill contract: ${publicOrigin}/skill.md
- Agent skills index: ${publicOrigin}/.well-known/skills/index.json
- Action catalog: ${publicOrigin}/api/actions
- A2A agent card: ${publicOrigin}/.well-known/agent-card.json
- Solana Agent Registry metadata: ${publicOrigin}/.well-known/agent-registration.json
- Aggregate demand telemetry: ${publicOrigin}/v0/commerce-demand.json
- Purchase evidence: ${publicOrigin}${purchaseEvidencePath}
- Buyer policy reference: ${buyerPolicyRelease}
- Wallet-policy conformance contract: ${publicOrigin}/schemas/wallet-policy-conformance-v1.json
- Stateful wallet-policy conformance contract: ${publicOrigin}/schemas/stateful-wallet-policy-conformance-v1.json
- Source: https://github.com/epistemedeus/x402-url-extractor
${callerResultClient ? `- Optional caller client descriptor: ${callerResultClient.descriptorUrl}
- Optional caller client archive: ${callerResultClient.archiveUrl}
` : ""}${callerGuide ? `\n${callerGuide}` : ""}`;
}

function paidOpenApiOperations(document) {
  const operations = [];
  if (!document?.paths || typeof document.paths !== "object") return operations;
  for (const [route, pathItem] of Object.entries(document.paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const operation = pathItem[method];
      if (!operation || typeof operation !== "object") continue;
      if (!operation["x-payment-info"]) continue;
      operations.push({
        method: method.toUpperCase(),
        route,
        operationId: operation.operationId || null,
      });
    }
  }
  return operations;
}

function operationKey(method, route) {
  return `${String(method || "GET").toUpperCase()} ${route}`;
}

function rootOperationKey(label) {
  const match = /^(GET|POST|PUT|PATCH|DELETE) (\/[^?#]*)(?:\?[^#]*)?$/.exec(label);
  if (!match) fail(`invalid root paid-route label ${label}`);
  return operationKey(match[1], match[2]);
}

// Configured actions own the machine inventory. Existing human-map labels are
// optional query hints, not a second authority for inclusion, price or effect.
export function buildRootPaidRoutes({ actions, alternate = null, hints = {} } = {}) {
  if (!Array.isArray(actions) || actions.length === 0) fail("actions are required");
  const labels = new Map();
  for (const label of Object.keys(hints)) {
    const key = rootOperationKey(label);
    if (labels.has(key)) fail(`duplicate root paid operation ${key}`);
    labels.set(key, label);
  }
  const routes = {};
  for (const action of [...actions, ...(alternate ? [alternate] : [])]) {
    const method = String(action.method || "GET").toUpperCase();
    const key = operationKey(method, action.route);
    if (!/^\/[^?#]+$/.test(action.route || "")) fail(`invalid action route ${action.route}`);
    const required = action.request?.schema?.properties?.queryParams?.required || [];
    const query = method === "GET" && required.length
      ? "?" + [...required].sort().map((name) => `${encodeURIComponent(name)}=`).join("&")
      : "";
    const label = labels.get(key) || key + query;
    if (Object.hasOwn(routes, label)) fail(`duplicate root paid operation ${key}`);
    if (!action.description) fail(`${key} lacks a description`);
    routes[label] = `${formatLlmsPrice(action.priceAtomicUsdc)} - ${flatten(action.description)}`;
  }
  return routes;
}

function validateRootPaidRoutes(routes, actions, alternate) {
  if (!routes || typeof routes !== "object" || Array.isArray(routes)) fail("root paidRoutes must be an object");
  const actual = new Map();
  for (const [label, value] of Object.entries(routes)) {
    const key = rootOperationKey(label);
    if (actual.has(key)) fail(`duplicate root paid operation ${key}`);
    actual.set(key, value);
  }
  const expected = [...actions, ...(alternate ? [alternate] : [])];
  for (const action of expected) {
    const key = operationKey(action.method || "GET", action.route);
    if (!actual.has(key)) fail(`${key} is missing from root paidRoutes`);
    if (!String(actual.get(key)).startsWith(`${formatLlmsPrice(action.priceAtomicUsdc)} - `)) {
      fail(`${key} root price drifted from configured action`);
    }
    actual.delete(key);
  }
  if (actual.size) fail(`root paidRoutes contains undeclared operation ${actual.keys().next().value}`);
}

export function validateMachineSurfaceParity({
  actions,
  alternate = null,
  openapi,
  mppOpenapi = null,
  manifestItems,
  mcpToolNames,
  agentCard,
  catalog,
  llms,
  rootPaidRoutes,
  callerResultClient = null,
} = {}) {
  if (!Array.isArray(actions) || actions.length === 0) fail("actions are required");
  const actionRoutes = actions.map((action) => {
    const method = String(action.method || "GET").toUpperCase();
    const route = String(action.route || "");
    if (!/^\/[^?#]+$/.test(route)) fail(`invalid action route ${route}`);
    if (!action.priceAtomicUsdc) fail(`${method} ${route} lacks a price`);
    if (!action.description) fail(`${method} ${route} lacks a description`);
    const paymentProtocols = Array.isArray(action.paymentProtocols) && action.paymentProtocols.length
      ? action.paymentProtocols.map((protocol) => String(protocol))
      : ["x402", "mpp"];
    return { method, route, priceAtomicUsdc: action.priceAtomicUsdc, paymentProtocols };
  });
  const canonicalKeys = actionRoutes.map((entry) => operationKey(entry.method, entry.route));
  if (new Set(canonicalKeys).size !== canonicalKeys.length) fail("canonical action keys must be unique");
  if (alternate) {
    if (!/^\/gateway\//.test(alternate.route || "")) fail("Circle alternate must use the /gateway path");
    if (canonicalKeys.includes(operationKey("GET", alternate.route))) {
      fail("Circle alternate must not duplicate a canonical action");
    }
  }

  if (rootPaidRoutes !== undefined) validateRootPaidRoutes(rootPaidRoutes, actionRoutes, alternate);

  const catalogActions = Array.isArray(catalog?.actions) ? catalog.actions : [];
  if (alternate && catalogActions.some((action) => action.route === alternate.route)) {
    fail("Circle alternate must not appear as a catalog action");
  }
  const catalogKeys = catalogActions.map((action) => operationKey(action.method || "GET", action.route));
  if (catalogKeys.join("\n") !== canonicalKeys.join("\n")) {
    fail("action catalog drifted from the canonical paid actions");
  }
  if (alternate) {
    if (catalog?.alternateAccess?.route !== alternate.route) {
      fail("Circle alternate is missing from catalog.alternateAccess");
    }
  } else if (catalog?.alternateAccess) {
    fail("catalog.alternateAccess is set without an alternate");
  }

  if (alternate) {
    const blob = JSON.stringify(agentCard || {});
    if (blob.includes(alternate.route)) fail("Circle alternate must not appear on the A2A agent card");
  }
  const routeSkills = (agentCard?.skills || []).filter((skill) => String(skill?.id || "").startsWith("discover-paid-action-"));
  if (routeSkills.length !== actions.length) fail("A2A route-skill count does not match canonical actions");

  if (!Array.isArray(manifestItems)) fail("manifest items are required");
  const manifestRoutes = manifestItems.map((item) => item?.resource?.routeTemplate);
  for (const action of actionRoutes) {
    if (!manifestRoutes.includes(action.route)) fail(`${action.method} ${action.route} is missing from the x402 manifest`);
  }
  if (alternate && !manifestRoutes.includes(alternate.route)) {
    fail(`alternate ${alternate.route} is missing from the x402 manifest`);
  }

  const openapiOps = paidOpenApiOperations(openapi);
  const openapiKeys = new Set(openapiOps.map((entry) => operationKey(entry.method, entry.route)));
  for (const action of actionRoutes) {
    if (!openapiKeys.has(operationKey(action.method, action.route))) {
      fail(`${action.method} ${action.route} is missing from OpenAPI payment operations`);
    }
  }
  if (alternate && !openapiKeys.has(operationKey("GET", alternate.route))) {
    fail(`alternate ${alternate.route} is missing from OpenAPI`);
  }
  if (mppOpenapi) {
    const mppKeys = new Set(paidOpenApiOperations(mppOpenapi).map((entry) => operationKey(entry.method, entry.route)));
    for (const action of actionRoutes) {
      const key = operationKey(action.method, action.route);
      const x402Only = action.paymentProtocols.length === 1 && action.paymentProtocols[0] === "x402";
      if (x402Only) {
        if (mppKeys.has(key)) fail(`${action.method} ${action.route} must not appear on MPP OpenAPI`);
        continue;
      }
      if (!mppKeys.has(key)) {
        fail(`${action.method} ${action.route} is missing from MPP OpenAPI`);
      }
    }
    if (alternate && mppKeys.has(operationKey("GET", alternate.route))) {
      fail("Circle alternate must not appear on MPP OpenAPI");
    }
  }

  const expectedMcp = actionRoutes.map((action) => mcpToolNameForRoute(action.route)).sort();
  // Free recipes and the runtime recovery read are not priced actions.
  const freeUnpaidMcpTools = new Set(["page_change", "careers_board_cold", "report_caller_result", "recover_paid_result", "trial_read"]);
  const actualMcp = [...new Set(mcpToolNames || [])].filter((name) => !freeUnpaidMcpTools.has(name)).sort();
  if (expectedMcp.join("\n") !== actualMcp.join("\n")) {
    fail("MCP tool names drifted from canonical paid actions");
  }

  const llmsRoutes = parseLlmsPaidRoutes(llms);
  const llmsByRoute = new Map(llmsRoutes.map((entry) => [entry.route, entry]));
  for (const action of actionRoutes) {
    const listed = llmsByRoute.get(action.route);
    if (!listed) fail(`${action.method} ${action.route} is missing from llms.txt`);
    if (action.method === "POST" && listed.method !== "POST") {
      fail(`POST ${action.route} is listed in llms.txt without POST`);
    }
    const expectedPrice = formatLlmsPrice(action.priceAtomicUsdc).slice(1);
    if (listed.price && listed.price !== expectedPrice) {
      fail(`${action.route} llms price drifted from $${expectedPrice}`);
    }
  }
  if (alternate) {
    const listed = llmsByRoute.get(alternate.route);
    if (!listed) fail(`alternate ${alternate.route} is missing from llms.txt`);
    if (!listed.sameProduct) fail("Circle alternate llms line must say it is the same preflight product");
  }
  if (callerResultClient) {
    const text = String(llms || "");
    if (callerResultClient.optional !== true || callerResultClient.charged !== false || callerResultClient.paymentRequired !== false) {
      fail("caller result client must stay optional, free, and unpaid");
    }
    const facts = [
      callerResultClient.archiveUrl,
      callerResultClient.descriptorUrl,
      callerResultClient.sha256,
      callerResultClient.sourceUrl,
      callerResultClient.modules?.mcp?.exportName,
      ...(callerResultClient.modules?.http?.exportNames || []),
      callerResultClient.feedback?.http?.path,
      callerResultClient.feedback?.mcp?.tool,
    ];
    for (const fact of facts) {
      if (!fact || !text.includes(fact)) fail(`llms.txt is missing caller result client fact ${fact || "empty"}`);
    }
    if (text.includes("createCallerResultFeedback")) fail("llms.txt invents createCallerResultFeedback");
    if (!text.includes("Feedback is optional and free.")) fail("llms.txt does not keep caller feedback optional and free");
  }

  return {
    ok: true,
    actionCount: actions.length,
    llmsCanonicalCount: actionRoutes.length,
    llmsAlternateCount: alternate ? 1 : 0,
    mcpToolCount: expectedMcp.length,
    killedCircleSurfaces: alternate ? [...CIRCLE_KILLED_SURFACES] : [],
  };
}
