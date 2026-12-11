import { AsyncLocalStorage } from "node:async_hooks";

import {
  AttributionError,
  assertNoForbiddenPii,
  classifyQuote,
  classifyX402Settlement,
  createAttributionMiddleware,
  createLedger,
} from "./agentic-attribution.mjs";

const requestStore = new AsyncLocalStorage();
const ledger = createLedger();
const inspect = createAttributionMiddleware({ brand: "samedaydesk" });

function metadataObjects(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const found = [];
  if (body.metadata && typeof body.metadata === "object") found.push(body.metadata);
  if (body.attribution && typeof body.attribution === "object") found.push(body.attribution);
  for (const meta of [body._meta, body.params && body.params._meta]) {
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) continue;
    // Payment credentials live beside baggage and legally carry payTo and nonce.
    const attribution = {};
    for (const [key, entry] of Object.entries(meta)) {
      if (key.startsWith("x402/")) continue;
      attribution[key] = entry;
    }
    found.push(attribution);
  }
  return found;
}

function rejectAttributionMetadata(body) {
  for (const value of metadataObjects(body)) assertNoForbiddenPii(value);
}

function noteUnpaidQuote(res) {
  if (res.statusCode !== 402) return;
  try {
    classifyQuote({ httpStatus: 402, isReceipt: false });
  } catch {
    // The request was already refused or answered. A quote is not a receipt.
  }
}

function failClosed(error, res, next) {
  if (error instanceof AttributionError && !res.headersSent) {
    res.set("Cache-Control", "no-store");
    res.status(400).json({ error: "attribution_rejected", code: error.code, charged: false });
    return;
  }
  next(error);
}

function runAttributed(req, res, next, handler) {
  return requestStore.run({ headers: req.headers || {}, referral: req.agentReferral }, () => {
    try {
      rejectAttributionMetadata(req.body);
    } catch (error) {
      return failClosed(error, res, next);
    }
    return inspect(req, res, (error) => {
      if (error) return failClosed(error, res, next);
      res.on("finish", () => noteUnpaidQuote(res));
      return handler();
    });
  });
}

export function attributionLedger() {
  return ledger;
}

export function agenticAttributionMiddleware(req, res, next) {
  // POST /mcp parses its own JSON-RPC body and inspects that body afterward.
  if (req.path === "/mcp") return next();
  return runAttributed(req, res, next, () => next());
}

export function enterMcpAttribution(req, res, next, handler) {
  return runAttributed(req, res, next, () => {
    Promise.resolve(handler()).catch((error) => {
      if (!res.headersSent) failClosed(error, res, next);
    });
  });
}

export function recordVerifiedX402Settlement(result, headers) {
  if (!result || result.success !== true) return null;
  const transaction = typeof result.transaction === "string" ? result.transaction : "";
  if (!transaction) return null;
  const event = classifyX402Settlement({
    success: true,
    transaction,
    verified: result.verified !== false,
    httpStatus: 200,
  }, { headers: headers || requestStore.getStore()?.headers || {} });
  if (event.isReceipt !== true) return null;
  return ledger.commit(event);
}

export function recordFacilitatorSettlement(context) {
  const receipt = recordVerifiedX402Settlement(context?.result);
  if (!receipt?.buyerMetrics) return;
  try {
    requestStore.getStore()?.referral?.observeSettlement(context);
  } catch {
    // Referral accounting cannot change a payment that has already settled.
  }
}

export function attributionErrorHandler(error, _req, res, next) {
  if (!(error instanceof AttributionError)) return next(error);
  if (res.headersSent) return next(error);
  res.set("Cache-Control", "no-store");
  return res.status(400).json({ error: "attribution_rejected", code: error.code, charged: false });
}
