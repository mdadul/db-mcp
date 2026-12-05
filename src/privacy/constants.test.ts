import assert from "node:assert/strict";
import test from "node:test";

import { clampTimeoutMs, LIMIT_BOUNDS } from "./constants.ts";

test("clampTimeoutMs falls back to the policy timeout when none is requested", () => {
  assert.equal(clampTimeoutMs(undefined, 10_000), 10_000);
});

test("clampTimeoutMs honours a requested timeout within bounds", () => {
  assert.equal(clampTimeoutMs(45_000, 10_000), 45_000);
});

test("clampTimeoutMs clamps requests to the allowed range", () => {
  assert.equal(clampTimeoutMs(999_999, 10_000), LIMIT_BOUNDS.timeoutMs.max);
  assert.equal(clampTimeoutMs(1, 10_000), LIMIT_BOUNDS.timeoutMs.min);
});
