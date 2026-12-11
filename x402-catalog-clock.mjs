import { createHash } from "node:crypto";

// 2026-01-01T00:00:00Z. The catalog second stays inside the following year.
const CATALOG_EPOCH_SECONDS = 1_767_225_600;
const CATALOG_WINDOW_SECONDS = 31_536_000;

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// A catalog fingerprint, not the request clock. The same items always return
// the same unix second.
export function catalogClockSeconds(items) {
  const canonical = stableStringify(JSON.parse(JSON.stringify(items ?? null)));
  const digest = createHash("sha256").update(canonical).digest();
  return CATALOG_EPOCH_SECONDS + (digest.readUInt32BE(0) % CATALOG_WINDOW_SECONDS);
}
