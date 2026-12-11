const BASE_MAINNET = "eip155:8453";

const USDC_TERMS_BY_NETWORK = new Map([
  [BASE_MAINNET, Object.freeze({
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    name: "USD Coin",
    version: "2",
    // Agent-readable atomic scale. EIP-712 uses name and version only.
    decimals: 6,
  })],
  ["eip155:84532", Object.freeze({
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    name: "USDC",
    version: "2",
  })],
]);

export function usdcTermsForNetwork(network) {
  const terms = USDC_TERMS_BY_NETWORK.get(network);
  if (!terms) throw new Error(`Unsupported USDC network: ${network}`);
  return terms;
}

function exactUsdcExtra(terms) {
  const extra = { name: terms.name, version: terms.version };
  if (terms.decimals !== undefined) extra.decimals = terms.decimals;
  return extra;
}

function declaredAsset(accept) {
  if (typeof accept?.asset === "string") return accept.asset;
  const price = accept?.price;
  if (price && typeof price === "object" && typeof price.asset === "string") return price.asset;
  return null;
}

export function createExactUsdcAcceptsFor({ network, payTo, maxTimeoutSeconds = 300 } = {}) {
  const terms = usdcTermsForNetwork(network);
  return (amount) => [{
    scheme: "exact",
    network,
    asset: terms.asset,
    amount,
    payTo,
    maxTimeoutSeconds,
    extra: exactUsdcExtra(terms),
  }];
}

// Route prices are dollar strings. @x402 resolves eip155:8453 to canonical Base
// USDC and then merges this extra onto { name, version }.
export function withBaseMainnetUsdcDecimals(routes) {
  const terms = usdcTermsForNetwork(BASE_MAINNET);
  const asset = terms.asset.toLowerCase();
  return Object.fromEntries(Object.entries(routes).map(([routeKey, route]) => {
    if (!route || !Array.isArray(route.accepts)) return [routeKey, route];
    return [routeKey, {
      ...route,
      accepts: route.accepts.map((accept) => {
        if (!accept || accept.scheme !== "exact" || accept.network !== BASE_MAINNET) return accept;
        const assetOnAccept = declaredAsset(accept);
        if (assetOnAccept && assetOnAccept.toLowerCase() !== asset) return accept;
        return { ...accept, extra: { ...accept.extra, decimals: terms.decimals } };
      }),
    }];
  }));
}
