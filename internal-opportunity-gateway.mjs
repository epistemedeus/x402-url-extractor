import { timingSafeEqual } from "node:crypto";

const OWNER_PAYMENT_HEADER = "x-samedaydesk-owner-payment";

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) || "");
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  const value = key ? headers[key] : "";
  return Array.isArray(value) ? String(value[0] || "") : String(value || "");
}

export function internalGatewayAuthorized(headers, expectedToken) {
  const expected = String(expectedToken || "");
  if (expected.length < 32) return false;
  const supplied = headerValue(headers, "x-samedaydesk-internal");
  const left = Buffer.from(supplied, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function ownerPaymentIntent(req) {
  // HTTP field names are case-insensitive. A single value must match exactly
  // after HTTP parsing. Reject duplicate fields, lists and array-valued input.
  if (req.headersDistinct?.[OWNER_PAYMENT_HEADER]?.length > 1) return "invalid";
  const values = typeof req.headers?.get === "function"
    ? [req.headers.get(OWNER_PAYMENT_HEADER)].filter(value => value !== null)
    : Object.entries(req.headers ?? {})
      .filter(([name]) => name.toLowerCase() === OWNER_PAYMENT_HEADER)
      .map(([, value]) => value);
  if (values.length === 0) return "absent";
  return values.length === 1 && values[0] === "required" ? "required" : "invalid";
}

function withInternalFreeDelivery(token, deliver) {
  return function internalDelivery(req, res, next) {
    if (!internalGatewayAuthorized(req.headers, token)) return next();
    const intent = ownerPaymentIntent(req);
    if (intent === "absent") return deliver(req, res);
    if (intent === "required") return next();
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");
    return res.status(400).json({ ok: false, code: "invalid_owner_payment_intent", charged: false });
  };
}

export function createInternalOpportunityPreflightHandler({
  token,
  getPlatformHealthCard,
  opportunityPreflight,
}) {
  if (typeof getPlatformHealthCard !== "function") throw new TypeError("getPlatformHealthCard is required");
  if (typeof opportunityPreflight !== "function") throw new TypeError("opportunityPreflight is required");

  return withInternalFreeDelivery(token, async function internalOpportunityPreflight(req, res) {
    try {
      const platform = typeof req.query.platform === "string"
        ? req.query.platform.trim().toLowerCase()
        : null;
      const platformCard = platform ? getPlatformHealthCard(platform) : null;
      const result = opportunityPreflight(req.query, { platformCard });
      res.set("Cache-Control", "no-store");
      res.set("X-Robots-Tag", "noindex, nofollow");
      return res.json({
        ...result,
        delivery: {
          transport: "pay-solana-gateway",
          upstreamAuthenticated: true,
          paymentEvidenceBoundary:
            "The external gateway owns payment verification and settlement. This response proves authenticated internal delivery only.",
        },
      });
    } catch (error) {
      return res.status(503).json({
        ok: false,
        error: String(error?.message || error),
        boundary: "No source-platform account, claim, bid, payment, or submission was touched.",
      });
    }
  });
}

export function createInternalPaymentOfferPreflightHandler({
  token,
  paymentOfferPreflight,
}) {
  if (typeof paymentOfferPreflight !== "function") throw new TypeError("paymentOfferPreflight is required");

  return withInternalFreeDelivery(token, async function internalPaymentOfferPreflight(req, res) {
    try {
      const result = await paymentOfferPreflight({ url: req.query.url });
      res.set("Cache-Control", "no-store");
      res.set("X-Robots-Tag", "noindex, nofollow");
      return res.json({
        ...result,
        delivery: {
          transport: "pay-solana-gateway",
          upstreamAuthenticated: true,
          paymentEvidenceBoundary:
            "The external gateway owns payment verification and settlement. This response proves authenticated internal delivery only.",
        },
      });
    } catch (error) {
      const status = Math.max(400, Math.min(599, Number(error?.statusCode) || 503));
      return res.status(status).json({
        ok: false,
        product: "samedaydesk-payment-offer-preflight",
        code: error?.code || "preflight_failed",
        error: String(error?.message || error),
        boundary: {
          targetCredentialsUsed: false,
          targetPaymentSigned: false,
          targetPaymentSent: false,
          targetResponseBodyRead: false,
          targetRedirectsFollowed: false,
          gatewayPayment:
            "The Solana gateway owns any buyer payment evidence; this internal service does not verify or restate it.",
        },
      });
    }
  });
}

export function createInternalSolanaTransactionReceiptHandler({
  token,
  solanaTransactionReceipt,
}) {
  if (typeof solanaTransactionReceipt !== "function") throw new TypeError("solanaTransactionReceipt is required");

  return withInternalFreeDelivery(token, async function internalSolanaTransactionReceipt(req, res) {
    try {
      const result = await solanaTransactionReceipt(req.query);
      res.set("Cache-Control", "no-store");
      res.set("X-Robots-Tag", "noindex, nofollow");
      return res.json({
        ...result,
        delivery: {
          transport: "pay-solana-gateway",
          upstreamAuthenticated: true,
          paymentEvidenceBoundary:
            "The external gateway owns payment verification and settlement. This response proves authenticated internal delivery only.",
        },
      });
    } catch (error) {
      return res.status(400).json({
        ok: false,
        product: "samedaydesk-solana-transaction-receipt",
        code: error?.code || "invalid_solana_transaction_receipt_request",
        error: String(error?.message || error),
        charged: false,
      });
    }
  });
}
