import { createHash } from "node:crypto";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import registry from "./server.json" with { type: "json" };
import { MODERN_MCP_PROTOCOL } from "./mcp-funnel.mjs";
import { COMPACT_MCP_PUBLIC_URL, COMPACT_TOOL_NAMES } from "./mcp-compact.mjs";
import { SERVICE_VERSION } from "./service-version.mjs";

export const GATEWAY_MCP_SERVER_INFO = Object.freeze({ name: "x402-data-gateway", version: SERVICE_VERSION });
const alias = "/.well-known/mcp.json";
const serverCard = "/.well-known/mcp/server-card.json";
const canonicalCard = "/mcp/server-card";
const aiCatalog = "/.well-known/ai-catalog.json";
const paths = [alias, serverCard, canonicalCard, aiCatalog];
const cardMedia = "application/mcp-server-card+json";
const catalogMedia = "application/ai-catalog+json";
const allow = "GET, HEAD, OPTIONS";

const registryDocument = { ...registry, version: GATEWAY_MCP_SERVER_INFO.version };
const protocolVersions = [MODERN_MCP_PROTOCOL, ...SUPPORTED_PROTOCOL_VERSIONS];
const compactMcpMeta = {
  url: COMPACT_MCP_PUBLIC_URL,
  transport: "streamable-http",
  method: "POST",
  tools: [...COMPACT_TOOL_NAMES],
};
const cardDocument = {
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  // The card requires a qualified ID; legacy MCP clients keep the short
  // initialize name. Publish the relationship for discovery consumers.
  // remotes[0] stays the existing tool menu. The compact remote is the 3-tool menu.
  name: registry.name,
  version: GATEWAY_MCP_SERVER_INFO.version,
  title: "SameDayDesk Gateway",
  description: registry.description,
  websiteUrl: registry.websiteUrl,
  _meta: {
    "com.samedaydesk/runtime-server-info": GATEWAY_MCP_SERVER_INFO,
    "com.samedaydesk/compact-mcp": compactMcpMeta,
  },
  remotes: [
    ...registry.remotes.map(remote => ({ ...remote, supportedProtocolVersions: protocolVersions })),
    { type: "streamable-http", url: COMPACT_MCP_PUBLIC_URL, supportedProtocolVersions: protocolVersions },
  ],
};
const remoteUrl = String(registry.remotes[0]?.url || "").replace(/\/$/, "");
const catalogEntries = [{
  identifier: "urn:air:agents.samedaydesk.com:mcp:x402-data-gateway",
  type: cardMedia,
  url: `${remoteUrl}/server-card`,
}];
let pricedRoutes = [];

export function publishGatewayPricedRoutes(routes) {
  pricedRoutes = (routes || []).map((route) => ({
    method: route.method || "GET",
    route: route.route,
    priceAtomicUsdc: String(route.priceAtomicUsdc),
    description: route.description,
    tags: [...route.tags],
    ...(route.sku ? { sku: route.sku } : {}),
  }));
  cardDocument._meta = {
    ...cardDocument._meta,
    "com.samedaydesk/priced-routes": pricedRoutes,
    "com.samedaydesk/compact-mcp": compactMcpMeta,
  };
}

function catalogDocument() {
  return {
    specVersion: "0.9",
    host: { displayName: "SameDayDesk Agent Gateway" },
    entries: catalogEntries,
    routes: pricedRoutes,
  };
}

function discoveryDocument(path) {
  if (path === alias) return { media: "application/json", body: registryDocument };
  if (path === aiCatalog) return { media: catalogMedia, body: catalogDocument() };
  return { media: cardMedia, body: cardDocument };
}

function representation(document) {
  const body = Buffer.from(JSON.stringify(document.body));
  return {
    body,
    etag: `"${createHash("sha256").update(body).digest("hex")}"`,
    media: `${document.media}; charset=utf-8`,
  };
}

function matchesEtag(header, etag) {
  const value = Array.isArray(header) ? header.join(",") : String(header || "");
  if (value.trim() === "*") return true;
  return value.split(",").some((part) => part.trim().replace(/^W\//i, "") === etag);
}

export function mountGatewayMcpCards(app) {
  // Keep the Registry manifest and Server Card separate, as on the SDS apex.
  // These declarations never enter a payment parser.
  app.use((req, res, next) => {
    if (!paths.includes(req.path)) return next();
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": allow,
      "Access-Control-Allow-Headers": "Accept, Content-Type, If-None-Match",
      "Access-Control-Expose-Headers": "ETag",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.originalUrl !== req.path) {
      return res.set("Cache-Control", "no-store").status(400).json({ error: "invalid_query", charged: false });
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      return res.set({ Allow: allow, "Cache-Control": "no-store" })
        .status(405).json({ error: "method_not_allowed", charged: false });
    }
    return next();
  });
  app.options(paths, (req, res, next) => paths.includes(req.path) ? res.status(204).end() : next());
  app.get(paths, (req, res, next) => {
    if (!paths.includes(req.path)) return next();
    const document = representation(discoveryDocument(req.path));
    res.set("Cache-Control", "public, max-age=3600");
    res.set("ETag", document.etag);
    res.set("Content-Type", document.media);
    res.set("Content-Length", String(document.body.length));
    if (matchesEtag(req.headers["if-none-match"], document.etag)) return res.status(304).end();
    if (req.method === "HEAD") return res.end();
    return res.end(document.body);
  });
}
