import { timingSafeEqual } from "node:crypto";
import {
  CALLER_ERROR_VERSION, callerErrorBucket, callerErrorSites, callerErrorSurfaces,
} from "./caller-error-catalog.mjs";

export function isPilotQa(value) {
  return typeof value === "string" && ["1", "true", "yes"].includes(value.trim().toLowerCase());
}

export function operatorProbe(value, expected) {
  return typeof expected === "string" && /^[A-Za-z0-9_-]{43}$/.test(expected)
    && typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value)
    && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

// Invoke once at the producing refusal boundary. A configured sink handles one
// attempt. Retrying an ambiguous write could double count a caller error.
export async function observeCallerError(write, surface, code, messageTemplate, { qa = false } = {}) {
  if (typeof write !== "function" || qa || !callerErrorSurfaces.includes(surface)) return;
  try {
    await write({ version: CALLER_ERROR_VERSION, surface, ...callerErrorBucket(code, messageTemplate) });
  } catch {
    // Counting is independent of the outcome delivered to the caller.
  }
}

// The owner supplies the write capability only to managed processes. CLI
// packages can provide an in-process sink without adding a default network call.
export function callerErrorWriter(site, env = process.env, fetcher = fetch, onFailure = () => {}) {
  if (!callerErrorSites.includes(site)) throw new Error("caller_error_site");
  const { COMMONS_CALLER_ERRORS_KEY: key, COMMONS_CALLER_ERRORS_QA_KEY: qa } = env;
  if (!key) return undefined;
  if (!operatorProbe(key, key) || (qa !== undefined && (!operatorProbe(qa, qa) || key === qa))) {
    onFailure("configuration");
    return undefined;
  }
  return async (event) => {
    const { code, messageTemplate } = callerErrorBucket(event.code, event.messageTemplate);
    if (event.version !== CALLER_ERROR_VERSION || !callerErrorSurfaces.includes(event.surface)) return;
    try {
      const reply = await fetcher("https://api.neomorphic.io/internal/commons/caller-errors", {
        method: "POST", redirect: "error", credentials: "omit", cache: "no-store",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ version: CALLER_ERROR_VERSION, site, surface: event.surface, code, messageTemplate }),
        signal: AbortSignal.timeout(1_500),
      });
      if (reply.status !== 204) {
        await reply.body?.cancel();
        onFailure(event.surface);
      }
    } catch {
      onFailure(event.surface);
    }
  };
}
