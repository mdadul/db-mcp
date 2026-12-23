import assert from "node:assert/strict";
import test from "node:test";

import { totalCountFailureNote } from "./queryHints.ts";

test("a total count that times out says so", () => {
  const timeout = new Error("canceling statement due to statement timeout");
  assert.match(totalCountFailureNote(timeout), /did not finish within the timeout/);

  const guard = new Error("Query timed out after 10s waiting for the database");
  guard.name = "ClientGuardTimeoutError";
  assert.match(totalCountFailureNote(guard), /did not finish within the timeout/);
});

test("any other failed total count is not reported as a timeout, and does not echo the driver message", () => {
  const syntax = new Error("near \"FROM\": syntax error, value was 'jane@example.com'");
  const note = totalCountFailureNote(syntax);
  assert.match(note, /could not be read/);
  assert.doesNotMatch(note, /timeout/);
  assert.equal(note.includes("jane@example.com"), false);
});
