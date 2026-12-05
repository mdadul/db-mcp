import assert from "node:assert/strict";
import test from "node:test";

import { countCallArguments, driverErrorHint, lintQuery } from "./dialectLint.ts";

test("redshift rejects STRING_AGG and points to LISTAGG", () => {
  const issue = lintQuery("SELECT string_agg(name, ',') FROM users", "redshift");
  assert.ok(issue);
  assert.match(issue.error, /STRING_AGG is not supported on Redshift/);
  assert.match(issue.hint, /LISTAGG/);
});

test("postgresql accepts STRING_AGG", () => {
  assert.equal(lintQuery("SELECT string_agg(name, ',') FROM users", "postgresql"), null);
});

test("STRING_AGG inside a string literal is not flagged", () => {
  assert.equal(lintQuery("SELECT 'string_agg(x)' AS note FROM users", "redshift"), null);
});

test("redshift rejects CONCAT with more than two arguments", () => {
  const issue = lintQuery("SELECT concat(id, name, status) FROM users", "redshift");
  assert.ok(issue);
  assert.match(issue.error, /exactly two arguments.*passes 3/);
  assert.match(issue.hint, /\|\|/);
});

test("redshift accepts CONCAT with two arguments and nested calls", () => {
  assert.equal(lintQuery("SELECT concat(name, upper(status)) FROM users", "redshift"), null);
  assert.equal(lintQuery("SELECT concat(substr(a, 1, 2), b) FROM users", "redshift"), null);
});

test("commas inside quoted text do not count as concat arguments", () => {
  assert.equal(lintQuery("SELECT concat('a, b, c', name) FROM users", "redshift"), null);
});

test("placeholder text is rejected on every SQL engine", () => {
  for (const engine of ["postgresql", "mysql", "sqlite", "redshift"] as const) {
    assert.ok(lintQuery("SELECT * FROM users WHERE name = '<customer_name>'", engine), engine);
    assert.ok(lintQuery("SELECT * FROM {{table}}", engine), engine);
    assert.ok(lintQuery("SELECT * FROM users WHERE id = YOUR_ID", engine), engine);
  }
});

test("ordinary comparisons are not placeholders", () => {
  assert.equal(lintQuery("SELECT * FROM users WHERE a < b AND c > d", "postgresql"), null);
});

test("mongodb is not linted as SQL", () => {
  assert.equal(lintQuery('{"collection":"orders","filter":{"x":"<y>"}}', "mongodb"), null);
});

test("countCallArguments counts top-level arguments only", () => {
  const sql = "concat(f(a, b), 'x,y', (c, d))";
  assert.equal(countCallArguments(sql, sql.indexOf("(")), 3);
  assert.equal(countCallArguments("concat()", 6), 0);
  assert.equal(countCallArguments("concat(a", 6), -1);
});

test("driverErrorHint names the supported equivalent", () => {
  assert.match(
    driverErrorHint("function string_agg(text, unknown) does not exist", "redshift") ?? "",
    /LISTAGG/,
  );
  assert.match(
    driverErrorHint("function concat(integer, unknown, integer) does not exist", "redshift") ?? "",
    /exactly two/,
  );
  assert.match(
    driverErrorHint("operator does not exist: integer || character varying", "redshift") ?? "",
    /CAST/,
  );
  assert.match(
    driverErrorHint('relation "orders_x" does not exist', "postgresql") ?? "",
    /get_database_schema/,
  );
  assert.match(
    driverErrorHint('column "nope" does not exist', "postgresql") ?? "",
    /get_table_schema/,
  );
  assert.equal(driverErrorHint("something unexpected", "postgresql"), null);
});
