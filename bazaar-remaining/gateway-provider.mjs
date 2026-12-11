/**
 * Unsigned provider read for the remaining-call CLI.
 * Railway command output and the quote HTTP response are the only external boundaries.
 * The internal token stays on the returned object and is never written or logged.
 * Deployment identity comes from the latest successful deploy, not a fixed release.
 */
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const RAILWAY = "/opt/homebrew/bin/railway";
const SCOPE = Object.freeze(["--project", "39cd108e-7036-40cd-97a7-8a86efa1cfd0", "--service", "1c51e546-ce5f-4d54-9ff9-ef9603674b01", "--environment", "02b78d43-d0f3-48b0-91ed-a2763ef8d2bd"]);
const check = (value, code) => { if (!value) throw new Error(code); };
let memory = null;

async function railway(args) {
  const stub = process.env.BAZAAR_RAILWAY_EXEC;
  if (stub) return (await import(pathToFileURL(stub).href)).exec(args);
  const { stdout } = await execFileAsync(RAILWAY, args, {
    env: {
      PATH: process.env.PATH || "",
      HOME: process.env.HOME || "",
      RAILWAY_CALLER: "skill:use-railway@1.3.0",
      RAILWAY_AGENT_SESSION: "pilot-bazaar-settlement-20261211",
    },
    timeout: 30000,
    maxBuffer: 1048576,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

async function quoteFetch(url, options) {
  const stub = process.env.BAZAAR_QUOTE_HTTP;
  if (stub) return (await import(pathToFileURL(stub).href)).fetch(url, options);
  return fetch(url, options);
}

function schemaSurface(accept) {
  const keys = new Set();
  const patterns = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "pattern" && typeof value === "string") patterns.push(value);
      else keys.add(key);
      if (key === "properties" && value && typeof value === "object") {
        for (const child of Object.values(value)) walk(child);
      }
    }
  };
  walk(accept?.outputSchema);
  return { schemaKeys: [...keys], schemaPatterns: patterns };
}

export async function readDeployment() {
  if (memory) return memory;
  const listed = await railway(["deployment", "list", ...SCOPE, "--limit", "2", "--json"]);
  check(Array.isArray(listed), "deployment_changed");
  const latest = listed.find((item) => item?.status === "SUCCESS" && item.id && item.meta?.commitHash);
  check(latest, "deployment_changed");
  const vars = await railway(["variable", "list", ...SCOPE, "--json"]);
  const secret = vars?.COMMERCE_INTERNAL_TOKEN;
  check(vars?.FACILITATOR === "cdp" && typeof secret === "string" && secret.length >= 32, "configured_facilitator");
  check(process.env.BAZAAR_ROUND_COMMON, "round_common_unbound");
  const round = await import(pathToFileURL(process.env.BAZAAR_ROUND_COMMON).href);
  let classes = [];
  try {
    classes = JSON.parse(vars.COMMERCE_PAYER_CLASSES || "[]");
  } catch {
    check(false, "internal_class");
  }
  const payer = String(round.pins?.payer || "").toLowerCase();
  check(classes.find((row) => String(row?.address || "").toLowerCase() === payer)?.class === "internal", "internal_class");
  memory = {
    id: latest.id,
    status: "SUCCESS",
    facilitator: "cdp",
    meta: { commitHash: latest.meta.commitHash },
    internalToken: secret,
    payerClass: "internal",
  };
  return memory;
}

export async function readQuote(row) {
  const deployment = await readDeployment();
  const response = await quoteFetch(row.resource, { method: "GET", redirect: "error" });
  check(response?.status === 402 && !response.headers?.get("payment-signature"), "quote_unsigned");
  const encoded = response.headers.get("payment-required");
  check(encoded, "quote_unsigned");
  let body;
  try {
    body = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    check(false, "quote_unsigned");
  }
  const accept = (body.accepts || []).find((item) => item.scheme === "exact" && item.network === "eip155:8453");
  check(accept, "quote_network");
  const surface = schemaSurface(accept);
  return {
    target: body.resource?.url,
    amountAtomic: String(accept.amount),
    payTo: accept.payTo,
    asset: accept.asset,
    network: accept.network,
    scheme: accept.scheme,
    extra: { name: accept.extra?.name, version: accept.extra?.version },
    maxTimeoutSeconds: accept.maxTimeoutSeconds,
    source: deployment.meta.commitHash,
    deployment: deployment.id,
    schemaKeys: surface.schemaKeys,
    schemaPatterns: surface.schemaPatterns,
    walletAccessed: false,
    paymentSigned: false,
    paymentSent: false,
  };
}
