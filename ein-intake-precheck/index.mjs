import { declareDiscoveryContract } from "../discovery-contract.mjs";
import terms from "./ein-terms.json" with { type: "json" };

export const EIN_PRECHECK_PATH = "/commerce/ein-intake-precheck";
export const EIN_PRECHECK_NETWORK = "eip155:8453";

const amount = "1000";
const description = "EIN.LLC company formation and EIN filing precheck.";
const mimeType = "application/json";
const serviceName = "EIN.LLC";
const tags = ["company-formation", "ein-filing", "state-filing-fee", "intake-precheck", "x402"];
const iconUrl = "https://ein.llc/apple-touch-icon.png";
const skillUrl = "https://ein.llc/skill.md";
const serviceSchema = { type: "string", enum: ["ein-only", "llc-ein-399"] };
const yesNo = { type: "string", enum: ["yes", "no"] };
const memberPattern = "^(?:[1-9]|1[0-9]|20)$";
const validMemberCount = new RegExp(memberPattern);
const serviceTerms = `EIN-only ${terms.einOnlyCents / 100} USD; formation ${terms.formationBaseCents / 100} USD plus state fee. Snapshot through ${terms.validThrough}.`;
const exampleInput = { service: "llc-ein-399", formed: "no", hasEin: "no", state: "Tennessee", memberCount: "1" };
const inputSchema = {
  type: "object",
  required: ["service", "formed", "hasEin"],
  additionalProperties: false,
  properties: {
    service: serviceSchema,
    formed: yesNo,
    hasEin: { type: "string", enum: ["no"] },
    state: { type: "string" },
    memberCount: { type: "string", pattern: memberPattern },
  },
};
const inputNotes = {
  service: "ein-only for an already formed US company or llc-ein-399 for a new US LLC with an EIN.",
  formed: "yes for a formed US company with ein-only; no for llc-ein-399.",
  hasEin: "Supply no only when the company does not already have an EIN.",
  state: "Full state name or District of Columbia. Required for llc-ein-399; omit for ein-only.",
  memberCount: "Whole number from 1 to 20. Required for Tennessee formation only.",
};
const cents = { type: "integer", minimum: 0 };
const outputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["service", "input", "currency", "serviceCents", "stateFeeCents", "estimatedTotalCents", "validThrough", "feeSource", "serviceTerms", "nextSteps", "skillUrl", "scope"],
  properties: {
    service: serviceSchema,
    input: inputSchema,
    currency: { const: "USD" },
    serviceCents: cents,
    stateFeeCents: cents,
    estimatedTotalCents: cents,
    validThrough: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
    feeSource: { type: "string" },
    serviceTerms: { type: "string" },
    nextSteps: { type: "array", items: { type: "string" } },
    skillUrl: { type: "string" },
    scope: { type: "string", const: "precheck_only" },
  },
};

const invalid = code => ({ ok: false, code, charged: false });

function resultFor(input) {
  const einOnly = input.service === "ein-only";
  const serviceCents = einOnly ? terms.einOnlyCents : terms.formationBaseCents;
  const stateFeeCents = einOnly ? 0 : input.state === "Tennessee"
    ? terms.tennesseeMemberFeesCents[Number(input.memberCount) - 1]
    : terms.stateFeesCents[input.state];
  return {
    service: input.service,
    input,
    currency: terms.currency,
    serviceCents,
    stateFeeCents,
    estimatedTotalCents: serviceCents + stateFeeCents,
    validThrough: terms.validThrough,
    feeSource: einOnly ? terms.source.catalog : terms.source.stateFees,
    serviceTerms,
    nextSteps: einOnly ? [
      "Sign in to EIN.LLC with a verified email and confirm your existing US company's formation details in the owner dashboard.",
      "Review the owned EIN-only quote and follow the signed SS-4 step when the draft is ready.",
    ] : [
      "Use EIN.LLC assess_formation and prepare_application. Review the exact service and state fee quote.",
      "Have the verified owner claim and complete the private intake before authorizing filing.",
    ],
    skillUrl,
    scope: "precheck_only",
  };
}

// Validate bounded, non-sensitive scalars and prepare the entire result before
// either payment rail sees the request.
export function prepareEinPrecheck(query) {
  if (Object.entries(query).some(([key, value]) => !Object.hasOwn(inputSchema.properties, key) || typeof value !== "string")) {
    return invalid("invalid_precheck_query");
  }
  const { service, formed, hasEin, state, memberCount } = query;
  if (!serviceSchema.enum.includes(service) || !yesNo.enum.includes(formed) || hasEin !== "no") {
    return invalid("unsupported_precheck_inputs");
  }
  if (service === "ein-only") {
    if (formed !== "yes" || state !== undefined || memberCount !== undefined) return invalid("existing_company_required");
  } else {
    if (formed !== "no" || !Object.hasOwn(terms.stateFeesCents, state)) return invalid("new_company_and_state_required");
    if (state === "Tennessee" ? !validMemberCount.test(memberCount) : memberCount !== undefined) {
      return invalid("invalid_formation_member_count");
    }
  }
  return { ok: true, result: resultFor({ service, formed, hasEin, ...(state && { state }), ...(memberCount && { memberCount }) }) };
}

export function validateEinPrecheck(req, res, next, publicUrl) {
  res.set("Cache-Control", "no-store");
  if (req.method !== "GET") {
    return res.set("Allow", "GET, OPTIONS").status(405).json(invalid("method_not_allowed"));
  }
  const requestOrigin = `${req.protocol}://${req.get("host")}`;
  if (requestOrigin !== new URL(publicUrl).origin || req.path !== EIN_PRECHECK_PATH ||
      req.originalUrl.length > 256 || req.get("transfer-encoding") ||
      (req.get("content-length") && req.get("content-length") !== "0")) {
    return res.status(400).json(invalid("invalid_precheck_query"));
  }
  if (res.locals.canonicalBareDiscovery) return next();
  const query = new URLSearchParams(req.originalUrl.slice(EIN_PRECHECK_PATH.length + 1));
  const values = Object.fromEntries(query);
  if ([...query].length !== Object.keys(values).length) return res.status(400).json(invalid("invalid_precheck_query"));
  const precheck = prepareEinPrecheck(values);
  if (!precheck.ok) return res.status(400).json({ ...precheck, skillUrl });
  res.locals.einPrecheck = precheck.result;
  return next();
}

export function requireCurrentEinPrecheck(req, res, next) {
  // Completed payments can still recover through the existing replay path.
  const isBarePrecheck = res.locals.canonicalBareDiscovery && req.path === EIN_PRECHECK_PATH;
  if ((res.locals.einPrecheck || isBarePrecheck) && new Date().toISOString().slice(0, 10) > terms.validThrough) {
    return res.status(503).json({ ...invalid("precheck_terms_expired"), skillUrl });
  }
  return next();
}

export function isEinPrecheckRequest(req, x402HttpServer, publicUrl) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (x402HttpServer.getRouteConfig(req.path, req.method)?.pattern === EIN_PRECHECK_PATH) return true;
  // MPP uses a URL-normalized pathname. Refuse any alias either rail would
  // recognize before that rail can see a credential on an unvalidated path.
  try { return new URL(req.url, publicUrl).pathname === EIN_PRECHECK_PATH; }
  catch { return false; }
}

export function serveEinPrecheck(_req, res) {
  if (!res.locals.einPrecheck) return res.status(400).json(invalid("invalid_precheck_query"));
  return res.json(res.locals.einPrecheck);
}

export function einPrecheckRegistration({ publicUrl, network, payTo, extensions }) {
  const metadata = { serviceName, tags, iconUrl };
  const resource = { url: new URL(EIN_PRECHECK_PATH, publicUrl).href, amount, description, mimeType, ...metadata };
  const example = resultFor(exampleInput);
  const discovery = declareDiscoveryContract({
    routeKey: `GET ${EIN_PRECHECK_PATH}`,
    input: exampleInput,
    inputSchema,
    output: { example },
    outputSchema,
    // Keep a typed example in the header. JSON and OpenAPI carry the full result.
    quoteOutputFields: { stateFeeCents: true },
  });
  const paywall = {
    ...metadata,
    accepts: [{ scheme: "exact", price: "$0.001", network, payTo }],
    // The HTTP adapter supplies the admitted request URL, including its query.
    description,
    mimeType,
    extensions: { ...extensions, ...discovery },
  };
  const openApi = {
    operationId: "einIntakePrecheck",
    tags: ["Company Formation"],
    summary: description,
    description: `The 0.001 USDC precheck covers a service path and estimate. ${serviceTerms} The owner reviews a separate EIN.LLC quote and authorizes any filing. The precheck does not determine legal eligibility or IRS acceptance.`,
    parameters: Object.entries(inputSchema.properties).map(([name, schema]) => ({
      name, in: "query", required: inputSchema.required.includes(name), description: inputNotes[name],
      schema: { ...schema, ...(Object.hasOwn(exampleInput, name) && { example: exampleInput[name] }) },
    })),
    responses: {
      "200": { description: "Supported service path, estimated fees and existing owner intake steps", content: { [mimeType]: { schema: outputSchema, example } } },
      "400": { description: "Missing, unknown or unsupported inputs. No charge." },
      "402": { description: "Payment required (x402 or MPP, 0.001 USDC on Base)." },
      "503": { description: "The pinned EIN.LLC terms are no longer current. No charge." },
    },
    externalDocs: { url: skillUrl },
  };
  return { resource, metadata, paywall, openApi };
}
