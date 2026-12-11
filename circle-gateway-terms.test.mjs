import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { selectFiniteRoute } from "./bazaar-finite-adapter/finite-adapter.mjs";
import { scopeFiniteRound } from "./bazaar-finite-adapter/checklist.mjs";
import {
  GATEWAY_VERIFYING_CONTRACT,
  gatewayFiniteIncompatibilities,
  projectGatewayPaymentRequired,
} from "./circle-gateway-terms.mjs";

const PAY_TO = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const RELATIVE = "/gateway/commerce/payment-offer-preflight?url=https%3A%2F%2Fagents.samedaydesk.com%2Fdefi%2Fmorpho-position%3Faddress%3D0x8ee9c15c3e5332cbc6ef39a2bb036c63c6549b6e";
const ABSOLUTE = `https://agents.samedaydesk.com${RELATIVE}`;

const configured = {
  x402Version: 2,
  resource: { url: RELATIVE, mimeType: "application/json" },
  accepts: [{
    scheme: "exact",
    network: "eip155:8453",
    asset: ASSET,
    amount: "5000",
    payTo: PAY_TO,
    maxTimeoutSeconds: 604900,
    extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: GATEWAY_VERIFYING_CONTRACT },
  }],
  extensions: { bazaar: { info: { input: { type: "http", method: "GET" } } } },
};

function refusal(requestUrl, paymentRequired) {
  try {
    selectFiniteRoute({ requestUrl, paymentRequired, expectedAmountAtomic: "5000" });
    return null;
  } catch (error) {
    return error.message;
  }
}

test("unsigned gateway challenge fails closed and URL recovery does not change the contract", () => {
  const failure = {
    unsigned: true,
    incompatibilities: gatewayFiniteIncompatibilities(configured),
    finiteRefusal: refusal(ABSOLUTE, configured),
    amountAtomic: configured.accepts[0].amount,
    payTo: configured.accepts[0].payTo,
    verifyingContract: configured.accepts[0].extra.verifyingContract,
  };
  const recoveredPayload = projectGatewayPaymentRequired(configured);
  const recovery = {
    unsigned: true,
    resource: recoveredPayload.resource.url,
    incompatibilities: gatewayFiniteIncompatibilities(recoveredPayload),
    finiteRefusal: refusal(recoveredPayload.resource.url, recoveredPayload),
    maxTimeoutSeconds: recoveredPayload.accepts[0].maxTimeoutSeconds,
    eip712Name: recoveredPayload.accepts[0].extra.name,
    eip712Version: recoveredPayload.accepts[0].extra.version,
    verifyingContract: recoveredPayload.accepts[0].extra.verifyingContract,
    amountAtomic: recoveredPayload.accepts[0].amount,
    payTo: recoveredPayload.accepts[0].payTo,
    asset: recoveredPayload.accepts[0].asset,
    gatewayRefused: scopeFiniteRound().refused.some((row) => row.id === "gateway-payment-offer-preflight"),
    prefixAtomic: scopeFiniteRound().balanceAtomicScope,
  };
  assert.deepEqual(failure.incompatibilities, ["relative_resource", "timeout_not_finite", "eip712_not_usd_coin_v2"]);
  assert.equal(failure.finiteRefusal, "finite_route_resource_not_absolute_request");
  assert.equal(recovery.resource, ABSOLUTE);
  assert.deepEqual(recovery.incompatibilities, ["timeout_not_finite", "eip712_not_usd_coin_v2"]);
  assert.equal(recovery.finiteRefusal, "finite_route_eip712_domain");
  assert.equal(recovery.maxTimeoutSeconds, 604900);
  assert.equal(recovery.eip712Name, "GatewayWalletBatched");
  assert.equal(recovery.verifyingContract, GATEWAY_VERIFYING_CONTRACT);
  assert.equal(recovery.amountAtomic, "5000");
  assert.equal(recovery.payTo, PAY_TO);
  assert.equal(recovery.gatewayRefused, true);
  assert.equal(recovery.prefixAtomic, "555000");
  assert.equal(scopeFiniteRound().balanceScope.some((row) => row.id.startsWith("gateway")), false);
  writeFileSync(new URL("./bazaar-finite-adapter/gateway-terms-evidence.json", import.meta.url), JSON.stringify({
    configured,
    failure,
    recovery,
  }, null, 2) + "\n");
});
