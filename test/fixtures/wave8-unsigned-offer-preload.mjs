import { registerHooks } from "node:module";
import { createOfferReceiptExtension, declareOfferReceiptExtension } from "@x402/extensions/offer-receipt";

// Exercise the existing offer/receipt extension and its actual wire schema
// using inert signature bytes. No key or chain operation exists in this stub.
const fixtureName = "wave8-fixture:commerce-trust";
const entry = new URL("../../server.js", import.meta.url).href;
const signature = `0x${"00".repeat(65)}`;

export function createCommerceTrust() {
  const issuer = {
    async issueOffer(resourceUrl, { acceptIndex, offerValiditySeconds, ...terms }) {
      return { format: "eip712", acceptIndex, signature,
        payload: { version: 1, resourceUrl, ...terms, validUntil: Math.floor(Date.now() / 1000) + offerValiditySeconds } };
    },
    async issueReceipt(resourceUrl, payer, network, transaction) {
      return { format: "eip712", signature,
        payload: { version: 1, resourceUrl, payer, network, transaction, issuedAt: Math.floor(Date.now() / 1000) } };
    },
  };
  return { enabled: true, issuer, resourceServerExtension: createOfferReceiptExtension(issuer),
    routeExtensions: declareOfferReceiptExtension({ includeTxHash: true }) };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === entry && specifier === "./commerce-trust.mjs") {
      return { url: fixtureName, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === fixtureName) {
      return { format: "module", shortCircuit: true,
        source: `export { createCommerceTrust } from ${JSON.stringify(import.meta.url)}` };
    }
    return nextLoad(url, context);
  },
});
