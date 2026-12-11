import assert from "node:assert/strict";
import { createServer } from "node:http";
import { CHAIN_CONFIGS } from "@circle-fin/x402-batching/client";

// Discovery needs the SDK's supported-kind handshake. Keep this transport
// read-only so discovery tests cannot verify or settle a payment.
export async function unsignedFacilitator(t) {
  const unexpected = [];
  const server = createServer((request, response) => {
    // Cursor cloud VMs probe every new listener. That scanner is not a facilitator client.
    if (request.headers["user-agent"] === "cursor-port-probe") {
      response.writeHead(404).end();
      return;
    }
    const circle = request.url === "/v1/x402/supported";
    if (request.method !== "GET" || (!circle && request.url !== "/supported")) {
      unexpected.push([request.method, request.url]);
      response.writeHead(405).end();
      return;
    }
    const kind = { x402Version: 2, scheme: "exact", network: "eip155:8453" };
    if (circle) kind.extra = {
      verifyingContract: CHAIN_CONFIGS.base.gatewayWallet,
      assets: [{ symbol: "USDC", address: CHAIN_CONFIGS.base.usdc }],
    };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      kinds: [kind], extensions: [], signers: {},
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(unexpected, []);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { FACILITATOR: "xpay", FACILITATOR_URL: origin, CIRCLE_GATEWAY_FACILITATOR_URL: origin, RECOVERY_FIXTURE_URL: origin };
}
