import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  assertReadOnly,
  capRowCount,
  injectLimit,
  maskNonCode,
  DEFAULT_ROW_LIMIT,
  totalCountQuery,
} from "./safety.ts";

describe("assertReadOnly", () => {
  const allowed = [
    "SELECT * FROM users",
    "select id from orders where id = 1",
    "EXPLAIN SELECT * FROM payments",
    "EXPLAIN ANALYZE SELECT 1",
    "SHOW TABLES",
    "DESCRIBE users",
    "DESC orders",
    "WITH cte AS (SELECT 1) SELECT * FROM cte",
    // REPLACE is also a string function; only REPLACE INTO writes
    "SELECT REPLACE(email, '@', '') FROM users",
    "select replace(name, 'a', 'b') as n from users",
  ];

  for (const sql of allowed) {
    test(`allows: ${sql.slice(0, 50)}`, () => {
      assert.doesNotThrow(() => assertReadOnly(sql));
    });
  }

  const blocked = [
    "INSERT INTO users VALUES (1)",
    "UPDATE users SET name = 'x'",
    "DELETE FROM users",
    "DROP TABLE users",
    "CREATE TABLE foo (id INT)",
    "ALTER TABLE users ADD COLUMN x INT",
    "TRUNCATE users",
    "SELECT * INTO new_table FROM users",
    "select id into temp backup from orders",
    "SELECT * FROM users INTO OUTFILE '/tmp/users.csv'",
    "SELECT secret INTO @v FROM keys",
    "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
    // Write inside a CTE — must be blocked
    "WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x",
    "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
    "WITH x AS (UPDATE t SET a=1 RETURNING *) SELECT * FROM x",
    "WITH x AS (REPLACE INTO t VALUES (1)) SELECT * FROM x",
  ];

  for (const sql of blocked) {
    test(`blocks: ${sql.slice(0, 60)}`, () => {
      assert.throws(() => assertReadOnly(sql));
    });
  }
});

describe("injectLimit", () => {
  test("appends LIMIT to a WITH ... SELECT query", () => {
    const result = injectLimit("WITH big AS (SELECT * FROM events) SELECT * FROM big", 50);
    assert.equal(result, "WITH big AS (SELECT * FROM events) SELECT * FROM big LIMIT 50");
  });

  test("appends default LIMIT to a plain SELECT", () => {
    const result = injectLimit("SELECT * FROM users");
    assert.equal(result, `SELECT * FROM users LIMIT ${DEFAULT_ROW_LIMIT}`);
  });

  test("respects a custom limit argument", () => {
    const result = injectLimit("SELECT 1", 10);
    assert.equal(result, "SELECT 1 LIMIT 10");
  });

  test("does not double-add LIMIT when already present", () => {
    const result = injectLimit("SELECT * FROM users LIMIT 5");
    assert.equal((result.match(/LIMIT/gi) ?? []).length, 1);
  });

  test("does not add LIMIT to EXPLAIN", () => {
    const result = injectLimit("EXPLAIN SELECT * FROM users");
    assert.ok(!result.toUpperCase().includes("LIMIT"));
  });

  test("does not add LIMIT to SHOW", () => {
    assert.ok(!injectLimit("SHOW TABLES").toUpperCase().includes("LIMIT"));
  });

  test("strips trailing semicolon", () => {
    const result = injectLimit("SELECT 1;");
    assert.ok(!result.endsWith(";"));
  });

  test("strips trailing semicolon before checking for existing LIMIT", () => {
    const result = injectLimit("SELECT * FROM t LIMIT 20;");
    assert.equal((result.match(/LIMIT/gi) ?? []).length, 1);
  });
});

describe("capRowCount", () => {
  test("appends a LIMIT on a new line so a trailing comment cannot swallow it", () => {
    assert.equal(
      capRowCount("SELECT * FROM t -- LIMIT 1000000", 101),
      "SELECT * FROM t -- LIMIT 1000000\nLIMIT 101",
    );
  });

  test("appends LIMIT after a trailing semicolon is stripped", () => {
    assert.equal(capRowCount("SELECT 1;", 5), "SELECT 1\nLIMIT 5");
  });

  test("lowers an oversized LIMIT to the cap", () => {
    assert.equal(
      capRowCount("SELECT * FROM big LIMIT 1000000", 101),
      "SELECT * FROM big LIMIT 101",
    );
  });

  test("keeps a LIMIT that is already below the cap", () => {
    assert.equal(capRowCount("SELECT * FROM big LIMIT 5", 101), "SELECT * FROM big LIMIT 5");
  });

  test("caps the MySQL offset form LIMIT <offset>, <count>", () => {
    assert.equal(
      capRowCount("SELECT * FROM big LIMIT 0, 1000000", 101, "mysql"),
      "SELECT * FROM big LIMIT 0, 101",
    );
  });

  test("replaces LIMIT ALL with the cap", () => {
    assert.equal(
      capRowCount("SELECT * FROM big LIMIT ALL", 101, "postgresql"),
      "SELECT * FROM big LIMIT 101",
    );
  });

  test("caps the count and keeps OFFSET", () => {
    assert.equal(
      capRowCount("SELECT * FROM big LIMIT 500 OFFSET 20", 101),
      "SELECT * FROM big LIMIT 101 OFFSET 20",
    );
  });

  test("a LIMIT inside a subquery does not count as the outer limit", () => {
    assert.equal(
      capRowCount("SELECT * FROM (SELECT * FROM big LIMIT 5) a CROSS JOIN big b", 101),
      "SELECT * FROM (SELECT * FROM big LIMIT 5) a CROSS JOIN big b\nLIMIT 101",
    );
  });

  test("a LIMIT inside a string literal or quoted identifier does not count", () => {
    assert.equal(
      capRowCount("SELECT 'LIMIT 1000000' AS \"LIMIT\" FROM t", 101),
      "SELECT 'LIMIT 1000000' AS \"LIMIT\" FROM t\nLIMIT 101",
    );
  });

  test("a LIMIT inside a WITH clause does not count as the outer limit", () => {
    assert.equal(
      capRowCount("WITH c AS (SELECT * FROM big LIMIT 9) SELECT * FROM c", 101),
      "WITH c AS (SELECT * FROM big LIMIT 9) SELECT * FROM c\nLIMIT 101",
    );
  });

  test("rejects two top-level LIMIT clauses", () => {
    assert.throws(() => capRowCount("SELECT 1 LIMIT 5 LIMIT 6", 101), /one top-level LIMIT/);
  });

  test("rejects a LIMIT expression it cannot cap", () => {
    assert.throws(
      () => capRowCount("SELECT * FROM big LIMIT (SELECT 1000)", 101),
      /Unsupported LIMIT/,
    );
  });

  test("rejects FETCH FIRST", () => {
    assert.throws(
      () => capRowCount("SELECT * FROM big FETCH FIRST 5 ROWS ONLY", 101),
      /FETCH FIRST/,
    );
  });
});

describe("maskNonCode", () => {
  test("keeps length and blanks literals, comments and parenthesised text", () => {
    const sql = "SELECT (1 LIMIT 2) 'x' FROM t -- LIMIT 3\nLIMIT 4";
    const masked = maskNonCode(sql);
    assert.equal(masked.length, sql.length);
    assert.equal((masked.match(/\bLIMIT\b/gi) ?? []).length, 1);
  });
});

describe("totalCountQuery", () => {
  test("counts the query without its top-level LIMIT", () => {
    const sql = totalCountQuery("SELECT id FROM users WHERE x = 1 ORDER BY id LIMIT 100 OFFSET 20");
    assert.equal(
      sql,
      "SELECT COUNT(*) AS total_rows FROM (\nSELECT id FROM users WHERE x = 1 ORDER BY id\n) AS db_mcp_total",
    );
  });

  test("keeps a LIMIT that belongs to a subquery", () => {
    const sql = totalCountQuery("SELECT * FROM (SELECT * FROM big LIMIT 5) a");
    assert.match(sql ?? "", /\(SELECT \* FROM big LIMIT 5\) a\n\) AS db_mcp_total$/);
  });

  test("returns null for FETCH FIRST", () => {
    assert.equal(totalCountQuery("SELECT * FROM big FETCH FIRST 5 ROWS ONLY"), null);
  });
});
