import assert from "node:assert/strict";
import test from "node:test";

import { advertiseDeclaredHttpRoute, bindDeclaredHttpRoute, decorateMcpTool, listMcpToolMetadata } from "./mcp-tool-metadata.mjs";

test("publishes unique action-oriented titles for every live MCP tool", () => {
  const metadata = listMcpToolMetadata();
  const freeNames = new Set(["page_change", "careers_board_cold", "report_caller_result", "trial_read"]);
  const paid = metadata.filter((entry) => !freeNames.has(entry.name));
  const free = metadata.filter((entry) => freeNames.has(entry.name));
  assert.equal(paid.length, 28);
  assert.equal(free.length, 4);
  assert.equal(new Set(metadata.map((entry) => entry.name)).size, metadata.length);
  assert.equal(new Set(metadata.map((entry) => entry.title)).size, metadata.length);
  for (const entry of paid) {
    assert.match(entry.title, /^(?:Extract|Read|Scan|Generate|Enrich|Audit|Inspect|Plan|Underwrite|Replay|Preflight|Verify|Evaluate|Search|Buy)\b/);
  }
  for (const entry of free) {
    assert.match(entry.description, /charged is false/);
    assert.doesNotMatch(entry.description, /USDC/);
  }
  const pageChange = free.find((entry) => entry.name === "page_change");
  assert.match(pageChange.title, /^Compare\b/);
  assert.match(free.find((entry) => entry.name === "careers_board_cold").title, /^Return\b/);
  assert.match(free.find((entry) => entry.name === "report_caller_result").title, /^Report\b/);
  assert.match(free.find((entry) => entry.name === "report_caller_result").description, /charged is false/);
  assert.doesNotMatch(free.find((entry) => entry.name === "report_caller_result").description, /https?:\/\//);
  const trialRead = free.find((entry) => entry.name === "trial_read");
  assert.match(trialRead.title, /^Read Public Page Under Shared Trial$/);
  assert.match(trialRead.description, /charged is false/);
  assert.match(trialRead.description, /same original authority/);
  assert.match(trialRead.description, /not idempotent or effect-free/);
  assert.doesNotMatch(trialRead.description, /USDC|not mcp:\/\//);
});

test("makes each overlapping web and company tool chooseable without renaming it", () => {
  const decorate = (name) => decorateMcpTool({ name, description: `${name} base contract` });
  const extract = decorate("extract");
  const extractBatch = decorate("extract_batch");
  const read = decorate("read");
  const schemaforge = decorate("schemaforge");
  const enrich = decorate("enrich");
  const deepAudit = decorate("deep_audit");
  const wallet = decorate("wallet_enrich");
  const morphoPosition = decorate("morpho_position");
  const morphoProtection = decorate("morpho_protection");
  const morphoUnderwrite = decorate("morpho_market_underwrite");
  const morphoReplay = decorate("morpho_preliquidation_replay");
  const settlementProof = decorate("settlement_proof");
  const sellerIntegrity = decorate("seller_integrity_audit");
  const contractQualified = decorate("contract_qualified_search");
  const surfaceBudget = decorate("agent_surface_budget_audit");
  const transactionReceipt = decorate("transaction_receipt");
  const solanaTransactionReceipt = decorate("solana_transaction_receipt");

  assert.equal(extract.name, "extract");
  assert.match(extract.description, /Use `read` instead/);
  assert.doesNotMatch(extract.description, /Use `extract_batch`/, "default-off selection copy must not recommend an unavailable tool");
  assert.doesNotMatch(extract.description, /lockfile_pin_delta/, "default-off selection copy must not recommend an unavailable tool");
  const lockfilePinDelta = decorate("lockfile_pin_delta");
  assert.match(lockfilePinDelta.description, /package-lock\.json/);
  assert.match(lockfilePinDelta.description, /informational/);
  assert.match(lockfilePinDelta.description, /x402 only/);
  assert.match(lockfilePinDelta.description, /customer-x402/);
  assert.doesNotMatch(lockfilePinDelta.description, /kit 1\.1\.0/);
  assert.doesNotMatch(lockfilePinDelta.description, /extract\/batch/);
  assert.doesNotMatch(lockfilePinDelta.description, /D26|EC2/i);
  assert.match(extractBatch.description, /Use `extract` for a single URL/);
  assert.match(read.description, /Use `extract` instead/);
  assert.match(schemaforge.description, /Use `deep_audit` instead/);
  assert.match(schemaforge.description, /does not guarantee AI citations/);
  assert.match(enrich.description, /Use `schemaforge` instead/);
  assert.match(deepAudit.description, /evidence from `enrich`/);
  assert.match(deepAudit.description, /template from `schemaforge`/);
  assert.match(wallet.description, /Use `enrich` for a company domain/);
  assert.match(morphoPosition.description, /Use `morpho_protection`/);
  assert.match(morphoProtection.description, /Use `morpho_position`/);
  assert.match(morphoUnderwrite.description, /Use `morpho_position` or `morpho_protection`/);
  assert.match(morphoReplay.description, /Use `morpho_market_underwrite`/);
  assert.match(morphoProtection.description, /unsigned ERC-20 approval plus Morpho call templates/);
  assert.match(settlementProof.description, /Use `payment_offer_preflight` before authorization/);
  assert.match(sellerIntegrity.description, /Use `payment_offer_preflight` instead/);
  assert.match(sellerIntegrity.description, /`agent_discoverability_audit` for catalog rank/);
  assert.match(sellerIntegrity.description, /GET or POST seller route/);
  assert.match(sellerIntegrity.description, /after a buyer integration fails/);
  assert.match(sellerIntegrity.description, /before the next paid retry or release/);
  assert.match(sellerIntegrity.description, /POST performs static-safe OpenAPI contract analysis and sends no target request/);
  assert.match(contractQualified.description, /Search Agent402 and the official MPP catalog/);
  assert.match(contractQualified.description, /Use `agent_discoverability_audit`/);
  assert.match(contractQualified.description, /`seller_integrity_audit`/);
  assert.match(surfaceBudget.description, /MCP tools\/list, OpenAPI, or both/);
  assert.match(surfaceBudget.description, /Unselected surfaces are not fetched or judged/);
  assert.match(surfaceBudget.description, /calls no target tool/);
  assert.match(transactionReceipt.description, /Use `settlement_proof` instead/);
  assert.match(solanaTransactionReceipt.description, /use `transaction_receipt` for Base or Ethereum/);
});

test("fails closed when a live tool lacks explicit selection metadata", () => {
  assert.throws(() => decorateMcpTool({ name: "new_tool", description: "new" }), /Missing MCP selection metadata/);
  assert.throws(() => decorateMcpTool({ name: "extract", description: "" }), /Missing MCP description/);
});

test("declared route advertisement names the catalog method and refuses a mismatched path", () => {
  const origin = "https://agents.samedaydesk.com";
  const cases = [
    ["extract", "GET", "/extract"],
    ["extract_batch", "POST", "/extract/batch"],
    ["lockfile_pin_delta", "POST", "/lockfile-pin-delta"],
  ];
  for (const [name, method, route] of cases) {
    const tool = decorateMcpTool({ name, description: `${name} base contract` });
    const bound = bindDeclaredHttpRoute(tool, { method, route, url: `${origin}${route}` });
    const advertised = advertiseDeclaredHttpRoute(tool.description, bound.declaredRoute);
    assert.equal(bound.declaredRoute.method, method);
    assert.equal(bound.declaredRoute.path, route);
    assert.match(advertised, new RegExp(`bound to ${method} ${origin}${route}, not mcp://`));
    assert.doesNotMatch(tool.description, /not mcp:\/\//);
  }
  assert.throws(
    () => advertiseDeclaredHttpRoute("Extract", { method: "POST", path: "/extract/batch", resourceUrl: `${origin}/extract` }),
    /declared_http_path_disagrees/,
  );
  assert.throws(
    () => bindDeclaredHttpRoute(
      { name: "extract_batch", description: "batch", paidHttp: { method: "GET", path: "/extract/batch", resourceUrl: `${origin}/extract/batch` } },
      { method: "POST", route: "/extract/batch", url: `${origin}/extract/batch` },
    ),
    /paid_http_disagrees/,
  );
  const free = decorateMcpTool({ name: "report_caller_result", description: "report base" });
  assert.match(free.description, /charged is false/);
  assert.doesNotMatch(free.description, /not mcp:\/\//);
});
