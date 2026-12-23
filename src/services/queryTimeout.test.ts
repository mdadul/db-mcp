import assert from "node:assert/strict";
import test from "node:test";

import { withQueryTimeout } from "./queryTimeout.ts";

test("a query that settles in time returns its value", async () => {
  assert.equal(await withQueryTimeout(Promise.resolve(7), 1_000), 7);
});

test("a query that keeps running is rejected with a timeout message", async () => {
  await assert.rejects(withQueryTimeout(new Promise(() => {}), 20), /timed out after 0\.02s/);
});

test("a query's own error is passed through unchanged", async () => {
  await assert.rejects(
    withQueryTimeout(Promise.reject(new Error("no such table: t")), 1_000),
    /no such table: t/,
  );
});
