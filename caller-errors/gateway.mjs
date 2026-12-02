import { callerErrorWriter, observeCallerError, operatorProbe } from "./caller-error-producer.mjs";

const write = callerErrorWriter("samedaydesk.com", process.env, fetch, surface => {
  console.warn("Commons caller-error count unavailable", surface);
});

const credentials = new Map([
  ["invalid_payment_signature", "x402_v2_credential"],
  ["unsupported_payment_header", "x402_v2_header"],
  ["unsupported_x402_version", "x402_v2_version"],
]);

const quickstart = "https://neomorphic.io/commons/skill.md";
const checkTerms = "Confirm the amount, network, asset and recipient in the payment offer before signing.";
const fixCredential = "Send a current x402 version 2 credential in PAYMENT-SIGNATURE.";

export function gatewayQuoteHelp(response, issue) {
  const fix = issue ? fixCredential : checkTerms;
  return {
    ...response,
    headers: { ...response.headers, "Content-Type": "application/problem+json" },
    body: {
      type: "about:blank", title: "Payment Required", status: 402,
      ...response.body,
      detail: issue ? `${issue.detail} ${fix} ${quickstart}` : `${fix} ${quickstart}`,
      help: { fix, url: quickstart },
    },
  };
}

export function gatewayMcpQuoteHelp(quote) {
  return { ...quote, help: { fix: checkTerms, url: quickstart } };
}

export function recordGatewayHttpRefusal(adapter, code) {
  const qa = operatorProbe(adapter.getHeader("commons-qa"), process.env.COMMONS_CALLER_ERRORS_QA_KEY);
  return observeCallerError(write, "http", code, credentials.get(code), { qa });
}

export function recordGatewayMcpRefusal(header) {
  const qa = operatorProbe(header, process.env.COMMONS_CALLER_ERRORS_QA_KEY);
  return observeCallerError(write, "mcp", undefined, undefined, { qa });
}
