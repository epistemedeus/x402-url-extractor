import "../independent-recovery-preload.mjs";
import express from "express";
import { registerHooks } from "node:module";

// Replace only the two downstream network reads. Keep the production entry,
// route registration, authorization shortcut, ordinary paywall and CORS.
const entry = new URL("../../server.js", import.meta.url).href;
const products = new Map([
  ["./payment-offer-preflight.mjs", "paymentOfferPreflight"],
  ["./solana-transaction-receipt.mjs", "solanaTransactionReceipt"],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const handler = context.parentURL === entry && products.get(specifier);
    if (!handler) return nextResolve(specifier, context);
    const original = nextResolve(specifier, context).url;
    const code = `export * from ${JSON.stringify(original)};
      export async function ${handler}() { return { ok: true, fixture: ${JSON.stringify(handler)} }; }`;
    return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
  },
});

const listen = express.application.listen;
express.application.listen = function (_port, callback) {
  return listen.call(this, 0, "127.0.0.1", function () {
    callback.call(this);
    process.send({ fixturePort: this.address().port });
  });
};
