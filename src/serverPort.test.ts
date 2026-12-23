import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_PORT, parsePort } from "./serverPort.ts";

test("an unset or blank PORT uses the default", () => {
  assert.equal(parsePort(undefined), DEFAULT_PORT);
  assert.equal(parsePort(""), DEFAULT_PORT);
  assert.equal(parsePort("  "), DEFAULT_PORT);
});

test("a whole number from 1 to 65535 is accepted", () => {
  assert.equal(parsePort("4081"), 4081);
  assert.equal(parsePort(" 1 "), 1);
  assert.equal(parsePort("65535"), 65535);
});

test("anything else is refused instead of becoming port 0 or NaN", () => {
  for (const value of ["0", "65536", "-1", "abc", "40.5", "4080x", "NaN"]) {
    assert.throws(() => parsePort(value), /PORT must be a whole number/, value);
  }
});
