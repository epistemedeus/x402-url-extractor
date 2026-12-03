import { callerErrorWriter, isPilotQa, observeCallerError, operatorProbe } from "./caller-error-producer.mjs";

import { PAYMENT_QUOTE_HTTP1_LIMIT } from "../payment-quote-envelope.mjs";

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
    ...(issue && { headers: { ...response.headers, "Content-Type": "application/problem+json" } }),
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
  const qa = isPilotQa(adapter.getHeader("x-pilot-qa")) ||
    operatorProbe(adapter.getHeader("commons-qa"), process.env.COMMONS_CALLER_ERRORS_QA_KEY);
  return observeCallerError(write, "http", code, credentials.get(code), { qa });
}

export function recordGatewayMcpRefusal(pilotQa, commonsQa) {
  const qa = isPilotQa(pilotQa) || operatorProbe(commonsQa, process.env.COMMONS_CALLER_ERRORS_QA_KEY);
  return observeCallerError(write, "mcp", undefined, undefined, { qa });
}

const helpLink = `<${quickstart}>; rel="help"`;

export function appendGatewayHelpLink(_req, res, next) {
  const send = res.end;
  res.end = function endWithHelp(chunk, encoding) {
    const contentType = String(this.getHeader("Content-Type") ?? "");
    if (this.statusCode === 402 && !this.headersSent
        && /^application\/(?:problem\+)?json\b/i.test(contentType)
        && (typeof chunk === "string" || Buffer.isBuffer(chunk))) {
      let help;
      try { help = JSON.parse(Buffer.isBuffer(chunk) ? chunk.toString(typeof encoding === "string" ? encoding : "utf8") : chunk)?.help; }
      catch { /* The existing response still owns unparseable bytes. */ }
      if (help?.url === quickstart && (help.fix === checkTerms || help.fix === fixCredential)) {
        // Include the status line, automatic Node fields and edge allowance.
        let size = 512;
        for (const [name, values] of Object.entries(this.getHeaders())) {
          for (const value of [values].flat()) size += Buffer.byteLength(`${name}: ${value}\r\n`);
        }
        const problemType = "application/problem+json";
        const mediaTypeBytes = Buffer.byteLength(problemType) - Buffer.byteLength(contentType);
        if (size + mediaTypeBytes < PAYMENT_QUOTE_HTTP1_LIMIT) {
          this.setHeader("Content-Type", problemType);
          size += mediaTypeBytes;
        }
        if (size + Buffer.byteLength(`Link: ${helpLink}\r\n`) < PAYMENT_QUOTE_HTTP1_LIMIT) {
          this.append("Link", helpLink);
        }
      }
    }
    return send.apply(this, arguments);
  };
  next();
}
