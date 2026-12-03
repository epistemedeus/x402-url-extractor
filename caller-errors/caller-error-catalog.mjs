export const CALLER_ERROR_VERSION = 1;
export const callerErrorSites = Object.freeze(["samedaydesk.com", "ein.llc", "neomorphic.io"]);
export const callerErrorSurfaces = Object.freeze(["http", "mcp", "cli"]);

const templates = new Map([
  ["bad_json", ["commons_json_object"]],
  ["duplicate_settlement", ["reconcile_payment_receipt"]],
  ["invalid_date", ["ein_wait_for_formation"]],
  ["gateway_unreachable", ["unpaid_terms_unavailable"]],
  ["header_overflow", ["read_payment_headers"]],
  ["invalid_input", ["commons_tool_arguments", "ein_route_two_booleans"]],
  ["invalid_payment_signature", ["x402_v2_credential"]],
  ["json_required", ["commons_json_required"]],
  ["mcp_initialize_failed", ["mcp_initialize_result_missing"]],
  ["payment_amount_mismatch", ["check_agreed_terms"]],
  ["payment_offer_header_budget", ["quote_header_budget"]],
  ["readback_required", ["neo_readback_operation"]],
  ["signature_required", ["commons_sign_request"]],
  ["tool_not_found", ["commons_list_tools"]],
  ["unknown_outcome", ["ein_recover_prepare", "neo_recover_operation"]],
  ["unsupported_payment_header", ["x402_v2_header"]],
  ["unsupported_x402_version", ["x402_v2_version"]],
]);

export const uncataloguedCallerError = Object.freeze({
  code: "uncatalogued", messageTemplate: "uncatalogued",
});

// Call sites select static template IDs. Error strings and request values
// have no representation in either the counter or the transport.
export function callerErrorBucket(code, messageTemplate) {
  return templates.get(code)?.includes(messageTemplate)
    ? { code, messageTemplate }
    : uncataloguedCallerError;
}
