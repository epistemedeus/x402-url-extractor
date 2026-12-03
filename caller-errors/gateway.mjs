import { callerErrorWriter, isPilotQa, observeCallerError, operatorProbe } from "./caller-error-producer.mjs";

import { PAYMENT_QUOTE_HTTP1_LIMIT, preparePaymentQuoteHeaders } from "../payment-quote-envelope.mjs";

const write = callerErrorWriter("samedaydesk.com", process.env, fetch, surface => {
  console.warn("Commons caller-error count unavailable", surface);
});

const credentials = new Map([
  ["invalid_payment_signature", "x402_v2_credential"],
  ["unsupported_payment_header", "x402_v2_header"],
  ["unsupported_x402_version", "x402_v2_version"],
]);

const quickstart = "https://neomorphic.io/commons/skill.md";
const checkTerms = "Confirm the amount, network, asset and recipient in the payment offer before signing.";
const fixCredential = "Send a current x402 version 2 credential in PAYMENT-SIGNATURE.";

export function gatewayQuoteHelp(response, issue) {
  const fix = issue ? fixCredential : checkTerms;
  return {
    ...response,
    ...(issue && { headers: { ...response.headers, "Content-Type": "application/problem+json" } }),
    body: {
      type: "about:blank", title: "Payment Required", status: 402,
      ...response.body,
      detail: issue ? `${issue.detail} ${fix} ${quickstart}` : `${fix} ${quickstart}`,
      help: { fix, url: quickstart },
    },
  };
}

export function gatewayMcpQuoteHelp(quote) {
  return { ...quote, help: { fix: checkTerms, url: quickstart } };
}

export function recordGatewayHttpRefusal(adapter, code) {
  const qa = isPilotQa(adapter.getHeader("x-pilot-qa")) ||
    operatorProbe(adapter.getHeader("commons-qa"), process.env.COMMONS_CALLER_ERRORS_QA_KEY);
  return observeCallerError(write, "http", code, credentials.get(code), { qa });
}

export function recordGatewayMcpRefusal(pilotQa, commonsQa) {
  const qa = isPilotQa(pilotQa) || operatorProbe(commonsQa, process.env.COMMONS_CALLER_ERRORS_QA_KEY);
  return observeCallerError(write, "mcp", undefined, undefined, { qa });
}

const helpLink = `<${quickstart}>; rel="help"`;

const knowledgeLink = id => `<https://api.neomorphic.io/api/v1/knowledge/${id}>; rel="help"`;
// Public API responses received with the same signatures and fixes as their canonical Commons units.
const auditInputLink = knowledgeLink("ku_75071fdc4fab64448098d6db05db23ba");
const auditCredentialLink = knowledgeLink("ku_3e6b3d2ce3a16ec8d2f05811e8197afa");
const extractUrlLink = knowledgeLink("ku_58042beb4ce674332f66100d83532ac8");
const batchShapeLink = knowledgeLink("ku_0cbf4bdb7f2a5402568bfa0cf9ae38b2");
const auditPath = "/commerce/seller-integrity-audit";
const auditInputErrors = new Set([
  "origin is required", "route is required", "origin and route are required",
  "origin must be a credential-free public HTTPS origin on port 443",
  "route must be one exact absolute path without parameters, query, or fragment",
]);

function inputHelpLink(path, method, body) {
  if (body?.ok !== false || body.charged !== false) return null;
  if (method === "GET" && path === auditPath && body.product === "samedaydesk-seller-integrity-audit"
      && auditInputErrors.has(body.error)) return auditInputLink;
  if (method === "GET" && (path === "/extract" || path === "/read")
      && body.error === "url must be a public HTTP or HTTPS URL") return extractUrlLink;
  if (method === "POST" && path === "/extract/batch" && body.product === "samedaydesk-extract-batch"
      && body.code === "urls_invalid") return batchShapeLink;
  return null;
}

function headerBytes(response) {
  // Account for the status line, automatic Node fields and edge allowance.
  return Object.entries(response.getHeaders()).reduce((size, [name, values]) =>
    size + [values].flat().reduce((sum, value) => sum + Buffer.byteLength(`${name}: ${value}\r\n`), 0), 512);
}

function appendCommonsHelpLink(response, link, size) {
  if (String(response.getHeader("Link") ?? "").includes(link)) return true;
  const added = Buffer.byteLength(`Link: ${link}\r\n`);
  if (added >= 200 || size + added >= PAYMENT_QUOTE_HTTP1_LIMIT) return false;
  response.append("Link", link);
  return true;
}

function matchesAuditCredential(body) {
  return body?.charged === false && body.help?.url === quickstart && body.help.fix === fixCredential &&
    credentials.has(body.code);
}

function jsonBody(response, chunk, encoding) {
  const contentType = String(response.getHeader("Content-Type") ?? "");
  if (!/^application\/(?:problem\+)?json\b/i.test(contentType) ||
      (typeof chunk !== "string" && !Buffer.isBuffer(chunk))) return;
  try { return JSON.parse(Buffer.isBuffer(chunk) ? chunk.toString(typeof encoding === "string" ? encoding : "utf8") : chunk); }
  catch { /* The existing response still owns unparseable bytes. */ }
}

export function appendGatewayHelpLink(req, res, next) {
  const path = req.path?.toLowerCase().replace(/\/+$/, "");
  const auditGet = req.method === "GET" && path === auditPath;
  if (auditGet) {
    // The envelope runs before this end wrapper. Give it the exact Link
    // before it selects and budgets the existing quote projection.
    res[preparePaymentQuoteHeaders] = (chunk, encoding) => {
      if (!matchesAuditCredential(jsonBody(res, chunk, encoding))) return;
      const before = {
        Link: res.getHeader("Link"),
        "Content-Type": res.getHeader("Content-Type"),
        "X-Powered-By": res.getHeader("X-Powered-By"),
      };
      const links = [before.Link].flat().filter(value => value !== undefined);
      if (!String(before.Link ?? "").includes(auditCredentialLink)) links.push(auditCredentialLink);
      // Keep every link-value in one list field and omit the Express banner.
      // This leaves room for the help link at the existing quote budget.
      res.setHeader("Link", links.join(","));
      res.setHeader("Content-Type", "application/problem+json");
      res.removeHeader("X-Powered-By");
      return () => {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) res.removeHeader(name);
          else res.setHeader(name, value);
        }
      };
    };
  }
  const inputGuard = (req.method === "GET" && [auditPath, "/extract", "/read"].includes(path)) ||
    (req.method === "POST" && path === "/extract/batch");
  const send = res.end;
  res.end = function endWithHelp(chunk, encoding) {
    const contentType = String(this.getHeader("Content-Type") ?? "");
    if ((this.statusCode === 402 || this.statusCode === 400 && inputGuard) && !this.headersSent) {
      const body = jsonBody(this, chunk, encoding);
      const help = body?.help;
      if (this.statusCode === 402 && help?.url === quickstart && (help.fix === checkTerms || help.fix === fixCredential)) {
        let size = headerBytes(this);
        const problemType = "application/problem+json";
        const mediaTypeBytes = Buffer.byteLength(problemType) - Buffer.byteLength(contentType);
        if (size + mediaTypeBytes < PAYMENT_QUOTE_HTTP1_LIMIT) {
          this.setHeader("Content-Type", problemType);
          size += mediaTypeBytes;
        }
        const matchedCredential = auditGet && matchesAuditCredential(body);
        if (!matchedCredential || !appendCommonsHelpLink(this, auditCredentialLink, size)) {
          appendCommonsHelpLink(this, helpLink, size);
        }
      } else if (this.statusCode === 400) {
        const link = inputHelpLink(path, req.method, body);
        if (link) appendCommonsHelpLink(this, link, headerBytes(this));
      }
    }
    return send.apply(this, arguments);
  };
  next();
}
