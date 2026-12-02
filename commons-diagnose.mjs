// The House owns the Commons probe, record index and observation counters.
const apiOrigin = "https://api.neomorphic.io";
const skill = "https://neomorphic.io/commons/skill.md";
export const COMMONS_DIAGNOSE_PATH = "/commons/diagnose";
export const COMMONS_DIAGNOSE_TOOL = "commons.diagnose";
export const COMMONS_DIAGNOSE_KINDS = ["auto", "x402", "mpp", "mcp", "a2a"];
export const COMMONS_DIAGNOSE_DESCRIPTION = "Check the public response of an x402, MPP, MCP or A2A endpoint for free and get the matching fixes.";

function problem(status, code, title, detail) {
  return { status, body: {
    type: `https://neomorphic.io/commons/errors#${code}`, title, status, detail: `${detail} ${skill}`,
  } };
}

export function createCommonsDiagnose({ fetchImpl = fetch, origin = apiOrigin } = {}) {
  const endpoint = new URL("/api/v1/diagnose", origin);
  return async ({ url, kind } = {}) => {
    if (typeof url !== "string" || !url || (kind !== undefined && typeof kind !== "string")) {
      return problem(400, "invalid_input", "public endpoint required", "Supply one public endpoint URL and an optional diagnose kind.");
    }
    const target = new URL(endpoint);
    target.searchParams.set("url", url);
    if (kind) target.searchParams.set("kind", kind);
    try {
      const res = await fetchImpl(target, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(11_000),
        headers: { accept: "application/json, application/problem+json" },
      });
      const type = res.headers.get("content-type") ?? "";
      if (res.status === 200 && type.startsWith("application/json")) return { status: 200, body: await res.json() };
      if ([400, 502].includes(res.status) && type.startsWith("application/problem+json")) {
        return { status: res.status, body: await res.json() };
      }
      await res.body?.cancel();
    } catch {
      // Keep a failed upstream read distinct from an observed target status.
    }
    return problem(502, "diagnose_unavailable", "diagnose unavailable", "Check the endpoint again with the Commons API.");
  };
}
