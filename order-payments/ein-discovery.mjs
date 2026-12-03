import { declareDiscoveryContract } from "../discovery-contract.mjs";
import { applyIndexingPayloadContinuity } from "../indexing-payload-continuity.mjs";

const orderPath = "/order-payments/ein/:id";
const uuid = { type: "string", pattern: "^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$" };
const atomic = { type: "string", pattern: "^[1-9][0-9]{0,15}$" };
const outputSchema = {
  type: "object",
  required: ["order", "version", "amount", "created", "expires", "network", "state"],
  properties: {
    order: uuid,
    version: { type: "string" },
    amount: atomic,
    created: { type: "integer" },
    expires: { type: "integer" },
    network: { const: "eip155:8453" },
    state: { enum: ["waiting", "seen", "paid", "held", "refund_pending", "refunded", "closed", "expired"] },
    receipt: {
      type: "object",
      properties: {
        transaction: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
        amount: atomic,
        transferLogIndex: { type: "integer", minimum: 0 },
        timestamp: { type: "string" },
      },
    },
  },
};

function declareEinDiscovery(example) {
  const { bazaar } = declareDiscoveryContract({
    method: "GET",
    ...(example && { pathParams: { id: example.order } }),
    pathParamsSchema: { properties: { id: uuid }, required: ["id"], additionalProperties: false },
    output: { example: example ?? {} },
    outputSchema,
    publishOutputExample: Boolean(example),
  });
  return { ...bazaar, routeTemplate: orderPath };
}

export function einQuoteDiscovery({ order, version, amount, created, expires, network, state }) {
  return declareEinDiscovery({ order, version, amount, created, expires, network, state });
}

// The scoped challenge carries the current quote. The indexing declaration
// carries the route template and schemas without copying order data as examples.
const indexingExtensions = { bazaar: declareEinDiscovery() };

export function einFacilitatorPayload(payload, terms, url) {
  const indexed = { ...payload };
  applyIndexingPayloadContinuity(indexed, {
    resource: {
      url,
      description: "Pay a confirmed US company formation or EIN quote. Get the payment URL from EIN.LLC open_paid_intake.",
      mimeType: "application/json",
    },
    extensions: indexingExtensions,
  }, terms);
  return indexed;
}
