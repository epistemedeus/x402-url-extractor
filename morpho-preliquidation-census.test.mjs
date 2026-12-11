import assert from "node:assert/strict";
import test from "node:test";

import { runPreLiquidationCensus } from "./morpho-preliquidation-census.mjs";

const MARKET_ID = `0x${"a".repeat(64)}`;

function page(status = 200) {
  return {
    data: {
      markets: {
        items: [{
          marketId: MARKET_ID,
          listed: true,
          creationBlockNumber: 1,
          creationTimestamp: 1786240200,
          lltv: "860000000000000000",
          loanAsset: { address: `0x${"1".repeat(40)}`, symbol: "USDC", decimals: 6, price: { usd: 1 } },
          collateralAsset: { address: `0x${"2".repeat(40)}`, symbol: "COL", decimals: 18, price: { usd: 2 } },
          state: {
            timestamp: 1786240200,
            borrowAssetsUsd: 10,
            supplyAssetsUsd: 20,
            liquidityAssetsUsd: 10,
            utilization: 0.5,
          },
          preLiquidations: { items: [], pageInfo: { count: 0, countTotal: 0, limit: 100, skip: 0 } },
        }],
        pageInfo: { count: 1, countTotal: 1, limit: 100, skip: 0 },
      },
    },
    status,
  };
}

test("census AssetPrice selection keeps usd and omits unsupported timestamp", async () => {
  let query = "";
  const result = await runPreLiquidationCensus({
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.morpho.org/graphql");
      query = JSON.parse(options.body).query;
      const assetPrices = [...query.matchAll(/price\s*\{([^}]*)\}/g)].map((match) => match[1].trim());
      if (assetPrices.some((fields) => /\btimestamp\b/.test(fields))) {
        return {
          ok: false,
          status: 400,
          json: async () => ({
            errors: [{ message: 'Cannot query field "timestamp" on type "AssetPrice".' }],
          }),
        };
      }
      const body = page();
      return { ok: true, status: body.status, json: async () => body.data ? { data: body.data } : body };
    },
  });

  assert.equal(query.includes("price { usd timestamp }"), false);
  assert.equal(query.includes("loanAsset { address symbol decimals price { usd } }"), true);
  assert.equal(query.includes("collateralAsset { address symbol decimals price { usd } }"), true);
  assert.equal(query.includes("state { timestamp borrowAssetsUsd supplyAssetsUsd liquidityAssetsUsd utilization }"), true);
  assert.equal(result.ok, true);
  assert.equal(result.summary.baseMarketsEnumerated, 1);
  assert.equal(result.summary.marketsWithPreLiquidation, 0);
});
