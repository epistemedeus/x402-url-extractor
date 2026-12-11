import assert from "node:assert/strict";
import test from "node:test";

import { catalogClockSeconds } from "./x402-catalog-clock.mjs";

test("catalog clock is a stable unix second derived from the items", () => {
  const items = [{ resource: { url: "https://agents.samedaydesk.com/extract" }, accepts: [{ amount: "5000" }] }];
  const first = catalogClockSeconds(items);
  const second = catalogClockSeconds(structuredClone(items));
  assert.equal(first, second);
  assert.equal(Number.isInteger(first), true);
  assert.ok(first >= 1_767_225_600);
  assert.ok(first < 1_767_225_600 + 31_536_000);
  assert.notEqual(catalogClockSeconds([{ resource: { url: "https://agents.samedaydesk.com/read" } }]), first);
  const started = Date.now();
  assert.equal(catalogClockSeconds(items), first);
  assert.ok(Date.now() - started < 1000);
});
