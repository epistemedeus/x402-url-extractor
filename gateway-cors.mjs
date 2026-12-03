// Browser CORS for the agents.samedaydesk.com discovery surfaces.
// Wildcard origin is credential-free. Paid 402 headers stay on the response
// and are listed in Access-Control-Expose-Headers so a browser can read them.

const A2A_CATALOG_PATH = "/a2a/message:send";

export const BROWSER_AGENT_CORS_PATHS = Object.freeze([
  "/mcp",
  A2A_CATALOG_PATH,
  "/.well-known/agent-card.json",
  "/.well-known/agent.json",
  "/openapi.json",
  "/llms.txt",
  "/skill.md",
  "/.well-known/x402",
]);

export const BROWSER_AGENT_CORS_ALLOW_ORIGIN = "*";
export const BROWSER_AGENT_CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
export const BROWSER_AGENT_CORS_ALLOW_HEADERS = "content-type";
const MCP_PROTOCOL_VERSION_HEADER = "mcp-protocol-version";
const A2A_VERSION_HEADER = "a2a-version";
const PAID_BROWSER_ALLOW_HEADERS = [
  "content-type", "payment-signature", "x-payment", "x-payment-signature", "authorization", "idempotency-key",
  "payment-required", "payment-response",
].join(", ");
export const BROWSER_AGENT_CORS_MAX_AGE = "86400";

// Response headers this gateway actually writes or replays for x402 and MPP.
export const GATEWAY_PAYMENT_EXPOSE_HEADERS = Object.freeze([
  "PAYMENT-REQUIRED",
  "PAYMENT-RESPONSE",
  "X-PAYMENT-RESPONSE",
  "WWW-Authenticate",
  "Payment-Receipt",
]);

const CREDENTIALS_HEADER = "access-control-allow-credentials";

export function createBrowserAgentCorsPolicy({
  allowOrigin = BROWSER_AGENT_CORS_ALLOW_ORIGIN,
  allowCredentials = false,
} = {}) {
  if (allowOrigin === "*" && allowCredentials) {
    throw new Error("refusing Access-Control-Allow-Credentials with Access-Control-Allow-Origin *");
  }
  if (allowCredentials) {
    throw new Error("browser agent CORS does not allow credentials");
  }
  return Object.freeze({
    allowOrigin,
    allowCredentials: false,
    allowMethods: BROWSER_AGENT_CORS_ALLOW_METHODS,
    allowHeaders: BROWSER_AGENT_CORS_ALLOW_HEADERS,
    maxAge: BROWSER_AGENT_CORS_MAX_AGE,
    exposeHeaders: GATEWAY_PAYMENT_EXPOSE_HEADERS.join(", "),
  });
}

export const BROWSER_AGENT_CORS_POLICY = createBrowserAgentCorsPolicy();

export function isBrowserAgentCorsPath(pathname) {
  const path = String(pathname || "").split("?", 1)[0];
  if (path.length > 1 && path.endsWith("/")) return false;
  return BROWSER_AGENT_CORS_PATHS.includes(path);
}

function blockCredentialHeader(res) {
  const original = res.setHeader.bind(res);
  res.setHeader = function setHeaderWithoutCredentials(name, value) {
    if (String(name).toLowerCase() === CREDENTIALS_HEADER) return res;
    return original(name, value);
  };
}

function paidBrowserMethods(document) {
  return new Map(Object.entries(document.paths).flatMap(([path, item]) => {
    const paid = ["get", "post"].filter(method => item[method]?.responses?.["402"]);
    if (!paid.length) return [];
    const methods = paid.flatMap(method => method === "get" ? ["GET", "HEAD"] : ["POST"]);
    return [[path, [...methods, "OPTIONS"].join(", ")]];
  }));
}

export function declarePaidBrowserCors(document) {
  const routes = paidBrowserMethods(document);
  const header = value => ({ schema: { type: "string", const: value } });
  for (const [path, methods] of routes) {
    const item = document.paths[path];
    const expose = header(BROWSER_AGENT_CORS_POLICY.exposeHeaders);
    const allowOrigin = header(BROWSER_AGENT_CORS_POLICY.allowOrigin);
    for (const operation of [item.get, item.post]) {
      if (!operation?.responses?.["402"]) continue;
      for (const [status, response] of Object.entries(operation.responses)) {
        response.headers = {
          ...response.headers,
          "Access-Control-Allow-Origin": allowOrigin,
          "Access-Control-Expose-Headers": expose,
          ...(status === "402" ? {
            "PAYMENT-REQUIRED": { description: "Base64-encoded x402 v2 quote, when offered.", schema: { type: "string" } },
          } : status === "200" ? {
            "PAYMENT-RESPONSE": { description: "Base64-encoded x402 settlement response, when paid through x402.", schema: { type: "string" } },
          } : {}),
        };
      }
    }
    item.options = {
      operationId: `${(item.get || item.post).operationId}CorsPreflight`,
      security: [],
      responses: { "204": {
        description: "Unpaid browser preflight",
        headers: {
          "Access-Control-Allow-Origin": allowOrigin,
          "Access-Control-Expose-Headers": expose,
          "Access-Control-Allow-Methods": header(methods),
          "Access-Control-Allow-Headers": header(PAID_BROWSER_ALLOW_HEADERS),
          "Access-Control-Max-Age": header(BROWSER_AGENT_CORS_POLICY.maxAge),
        },
      } },
    };
  }
  return routes;
}

export function createBrowserAgentCorsMiddleware({ paidMethods = () => undefined } = {}) {
  return function browserAgentCors(req, res, next) {
    const paid = paidMethods(req.path.toLowerCase().replace(/\/+$/, ""));
    if (!paid && !isBrowserAgentCorsPath(req.path)) return next();
    const policy = BROWSER_AGENT_CORS_POLICY;
    const isA2aCatalog = req.path === A2A_CATALOG_PATH;
    blockCredentialHeader(res);
    res.setHeader("Access-Control-Allow-Origin", policy.allowOrigin);
    if (!isA2aCatalog) res.setHeader("Access-Control-Expose-Headers", policy.exposeHeaders);
    if (String(req.method || "GET").toUpperCase() !== "OPTIONS") return next();
    res.setHeader("Access-Control-Allow-Methods", paid || (isA2aCatalog ? "POST, OPTIONS" : policy.allowMethods));
    const versionHeader = isA2aCatalog ? A2A_VERSION_HEADER
      : req.path === "/mcp" ? MCP_PROTOCOL_VERSION_HEADER : null;
    res.setHeader("Access-Control-Allow-Headers", paid ? PAID_BROWSER_ALLOW_HEADERS
      : versionHeader ? `${policy.allowHeaders}, ${versionHeader}` : policy.allowHeaders);
    res.setHeader("Access-Control-Max-Age", policy.maxAge);
    res.status(204);
    res.setHeader("Content-Length", "0");
    return res.end();
  };
}

export const browserAgentCorsMiddleware = createBrowserAgentCorsMiddleware();
