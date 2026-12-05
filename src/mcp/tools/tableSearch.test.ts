import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { editDistance, matchScore, searchTables, tokenize } from "./tableSearch.ts";

const tables = [
  { table_name: "ext_dispatch_run_provider_history", table_type: "BASE TABLE" },
  { table_name: "ext_dispatch_run", table_type: "BASE TABLE" },
  { table_name: "workorders", table_type: "BASE TABLE" },
  { table_name: "analytics.orders", table_type: "BASE TABLE" },
  { table_name: "users", table_type: "BASE TABLE" },
];

describe("tokenize", () => {
  test("splits on punctuation and lowercases", () => {
    assert.deepEqual(tokenize("Ext_Dispatch-Run.Provider"), ["ext", "dispatch", "run", "provider"]);
  });
});

describe("editDistance", () => {
  test("counts single-character edits", () => {
    assert.equal(editDistance("orders", "orders"), 0);
    assert.equal(editDistance("order", "orders"), 1);
    assert.equal(editDistance("ordres", "orders"), 2);
    assert.equal(editDistance("dispatch", "dispatc"), 1);
  });
});

describe("matchScore", () => {
  test("is the share of filter words found in the name", () => {
    assert.equal(matchScore("dispatch run", "ext_dispatch_run"), 1);
    assert.equal(
      matchScore("workorder dispatch run provider history", "ext_dispatch_run_provider_history"),
      0.8,
    );
  });

  test("allows a one-letter typo in a longer word", () => {
    assert.equal(matchScore("dispach", "ext_dispatch_run"), 1);
  });

  test("does not fuzzy-match short words", () => {
    assert.equal(matchScore("ord", "users"), 0);
  });

  test("matches schema-qualified names", () => {
    assert.equal(matchScore("analytics orders", "analytics.orders"), 1);
  });
});

describe("searchTables", () => {
  test("returns every table when there is no filter", () => {
    const result = searchTables(tables);
    assert.equal(result.matches.length, tables.length);
    assert.deepEqual(result.suggestions, []);
  });

  test("finds a table with a partly-wrong name, ranked by match", () => {
    const result = searchTables(tables, "workorder dispatch run provider history");
    assert.equal(result.matches[0]?.table_name, "ext_dispatch_run_provider_history");
    assert.equal(result.matches[0]?.match_score, 0.8);
    assert.ok(result.matches.every((t) => t.match_score >= 0.5));
  });

  test("prefers exact over partial matches", () => {
    const result = searchTables(tables, "dispatch run");
    assert.equal(result.matches[0]?.table_name, "ext_dispatch_run");
  });

  test("returns closest names when nothing matches", () => {
    const result = searchTables(tables, "payments");
    assert.deepEqual(result.matches, []);
    assert.ok(result.suggestions.length > 0);
    assert.ok(result.suggestions.length <= 5);
  });
});
