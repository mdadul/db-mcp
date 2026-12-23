import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseMysqlEnumValues, quoteSqliteIdentifier, schemaFallbackHint } from "./schemaNotes.ts";

describe("parseMysqlEnumValues", () => {
  test("reads the values of an enum column", () => {
    assert.deepEqual(parseMysqlEnumValues("enum('open','closed','cancelled')"), [
      "open",
      "closed",
      "cancelled",
    ]);
  });

  test("unescapes doubled quotes inside a value", () => {
    assert.deepEqual(parseMysqlEnumValues("enum('it''s','ok')"), ["it's", "ok"]);
  });

  test("returns undefined for non-enum types", () => {
    assert.equal(parseMysqlEnumValues("varchar(255)"), undefined);
    assert.equal(parseMysqlEnumValues("set('a','b')"), undefined);
    assert.equal(parseMysqlEnumValues(null), undefined);
  });
});

describe("schemaFallbackHint", () => {
  test("gives a Redshift information_schema query that does not depend on svv_table_info", () => {
    const hint = schemaFallbackHint("redshift", "analytics.dispatch_runs");
    assert.match(hint, /get_table_schema failed/);
    assert.match(hint, /information_schema\.columns/);
    assert.match(hint, /table_name = 'dispatch_runs'/);
    assert.match(hint, /table_schema = 'analytics'/);
    assert.doesNotMatch(hint, /svv_table_info/i);
  });

  test("escapes quotes in table names", () => {
    assert.match(schemaFallbackHint("postgresql", "o'brien"), /table_name = 'o''brien'/);
  });

  test("only Redshift treats a dot as a schema separator; other engines keep the whole name", () => {
    // The SQLite, MySQL and PostgreSQL metadata readers use the whole name, so the hint must too.
    assert.match(schemaFallbackHint("sqlite", "orders.v2"), /SELECT \* FROM "orders\.v2" LIMIT 0/);
    assert.match(schemaFallbackHint("postgresql", "orders.v2"), /table_name = 'orders\.v2'/);
    assert.doesNotMatch(schemaFallbackHint("postgresql", "orders.v2"), /AND table_schema =/);
  });

  test("the SQL in a hint can be copied and run as written", () => {
    for (const engine of ["mysql", "postgresql", "redshift"] as const) {
      const hint = schemaFallbackHint(engine, "orders");
      const sql = hint.slice(hint.indexOf("SELECT"));
      assert.doesNotMatch(sql, /ordinal_position\.$/, engine);
    }
  });

  test("MySQL uses the current database; SQLite reads columns from an empty select", () => {
    assert.match(schemaFallbackHint("mysql", "orders"), /table_schema = DATABASE\(\)/);
    assert.match(schemaFallbackHint("sqlite", "orders"), /SELECT \* FROM "orders" LIMIT 0/);
  });
});

describe("quoteSqliteIdentifier", () => {
  test("wraps the name in double quotes", () => {
    assert.equal(quoteSqliteIdentifier("orders"), '"orders"');
  });

  test("doubles embedded double quotes instead of using JSON escapes", () => {
    assert.equal(quoteSqliteIdentifier('or"ders'), '"or""ders"');
    assert.equal(quoteSqliteIdentifier("a\\b"), '"a\\b"');
  });
});
