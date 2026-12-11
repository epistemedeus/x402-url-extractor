export const GATEWAY_PUBLIC_ORIGIN = "https://agents.samedaydesk.com";
export const GATEWAY_VERIFYING_CONTRACT = "0x77777777dcc4d5a8b6e418fd04d8997ef11000ee";

export function absoluteGatewayResourceUrl(publicOrigin, resourceUrl) {
  const origin = new URL(publicOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.port || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Circle Gateway public origin is invalid");
  }
  let url;
  try { url = new URL(resourceUrl, origin.origin); }
  catch { throw new Error("Circle Gateway resource URL is invalid"); }
  if (url.origin !== origin.origin || url.username || url.password || url.hash) {
    throw new Error("Circle Gateway resource URL is invalid");
  }
  return url.toString();
}

export function projectGatewayPaymentRequired(payload, { publicOrigin = GATEWAY_PUBLIC_ORIGIN, resourceMetadata = {}, extensions = {} } = {}) {
  if (!payload || payload.x402Version !== 2 || !payload.resource || typeof payload.resource !== "object") {
    throw new Error("Circle Gateway PAYMENT-REQUIRED payload is invalid");
  }
  return {
    ...payload,
    resource: {
      ...payload.resource,
      ...resourceMetadata,
      url: absoluteGatewayResourceUrl(publicOrigin, payload.resource.url),
    },
    ...(Object.keys(extensions).length > 0 ? { extensions: { ...(payload.extensions || {}), ...extensions } } : {}),
  };
}

export function gatewayFiniteIncompatibilities(payload) {
  const offer = payload?.accepts?.[0] || {};
  const reasons = [];
  const url = payload?.resource?.url;
  if (typeof url !== "string" || !url.startsWith("https://")) reasons.push("relative_resource");
  if (offer.maxTimeoutSeconds !== 300) reasons.push("timeout_not_finite");
  if (offer.extra?.name !== "USD Coin" || offer.extra?.version !== "2") reasons.push("eip712_not_usd_coin_v2");
  return reasons;
}
