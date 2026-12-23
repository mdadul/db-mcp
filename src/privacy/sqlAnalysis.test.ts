import assert from "node:assert/strict";
import test from "node:test";

import type { DbEngineType } from "@server/domain/dbEngine.ts";

import {
  PII_CATEGORIES,
  policyFromStorage,
  type ColumnRule,
  type PrivacyMode,
  type PrivacyPolicy,
} from "./policy.ts";
import { analyzeQuery } from "./sqlAnalysis.ts";

function policy(mode: PrivacyMode, columnRules: Partial<ColumnRule>[] = []): PrivacyPolicy {
  return {
    ...policyFromStorage(mode, null),
    columnRules: columnRules.map((rule) => ({ table: null, action: "block", column: "", ...rule })),
  };
}

/** The same policy with every category set to mask, so no column is blocked. */
function withoutBlocks(p: PrivacyPolicy): PrivacyPolicy {
  return {
    ...p,
    columnRules: p.columnRules.filter((rule) => rule.action !== "block"),
    categoryActions: Object.fromEntries(PII_CATEGORIES.map((category) => [category, "mask"])),
  };
}

function withHiddenTables(p: PrivacyPolicy, hiddenTables: string[]): PrivacyPolicy {
  return { ...p, hiddenTables };
}

const strict = policy("strict");
const balanced = policy("balanced");

function rejected(
  query: string,
  p: PrivacyPolicy = strict,
  engine: Exclude<DbEngineType, "mongodb"> = "postgresql",
) {
  const result = analyzeQuery(query, engine, p);
  return !result.ok;
}

test("blocked columns selected directly in the outer SELECT list run and come back masked", () => {
  for (const query of [
    "SELECT password_hash FROM users",
    "SELECT id, email, password_hash FROM users",
    "SELECT u.password_hash AS secret FROM users u",
    "SELECT * FROM users",
    "SELECT id, api_key FROM keys UNION ALL SELECT id, api_key FROM old_keys",
    "SELECT id, password_hash FROM users WHERE id = 1 ORDER BY id",
  ]) {
    assert.equal(rejected(query), false, query);
    assert.equal(rejected(query, balanced), false, `balanced: ${query}`);
  }
  for (const engine of ["mysql", "sqlite", "redshift"] as const) {
    assert.equal(rejected("SELECT id, password_hash FROM users", strict, engine), false, engine);
  }
});

test("blocked columns are rejected everywhere outside the outer SELECT list", () => {
  for (const query of [
    "SELECT id FROM users WHERE password_hash LIKE 'a%'",
    "SELECT password_hash FROM users ORDER BY 1",
    "SELECT password_hash, count(*) FROM users GROUP BY 1",
    "SELECT COUNT(DISTINCT password_hash) FROM users",
    "SELECT password_hash FROM users UNION SELECT api_key FROM keys",
    "SELECT * FROM (SELECT password_hash FROM users) t",
    "SELECT id FROM users ORDER BY api_token",
    "SELECT count(*) FROM users GROUP BY password",
    "SELECT u.id FROM users u JOIN sessions s ON s.session_token = u.id",
    "SELECT id FROM users WHERE id IN (SELECT user_id FROM keys WHERE api_key = 'x')",
    "WITH x AS (SELECT password_hash AS p FROM users) SELECT count(*) FROM x",
    "SELECT length(password_hash) AS n FROM users",
    "EXPLAIN ANALYZE SELECT id FROM users WHERE password_hash LIKE 'a%'",
  ]) {
    assert.equal(rejected(query), true, query);
    assert.equal(rejected(query, balanced), true, `balanced: ${query}`);
  }
  for (const engine of ["mysql", "sqlite", "redshift"] as const) {
    assert.equal(
      rejected("SELECT id FROM users WHERE password_hash LIKE 'a%'", strict, engine),
      true,
      engine,
    );
  }
});

test("ordinary queries and masked columns in predicates are allowed", () => {
  for (const query of [
    "SELECT * FROM users",
    "SELECT id, email FROM users WHERE id = 1",
    "SELECT o.id, sum(o.total) FROM orders o GROUP BY o.id ORDER BY 2 DESC",
    "SHOW TABLES",
  ]) {
    const result = analyzeQuery(query, "postgresql", strict);
    assert.equal(result.ok, true, query);
  }
});

test("masked and hashed columns are allowed only as direct references, GROUP BY, or COUNT", () => {
  for (const query of [
    "SELECT email FROM users",
    "SELECT u.email AS contact FROM users u",
    "SELECT * FROM users",
    "SELECT email FROM users GROUP BY email",
    "SELECT COUNT(email), COUNT(DISTINCT email) FROM users",
  ]) {
    assert.equal(rejected(query), false, query);
  }

  for (const query of [
    "SELECT count(*) FROM users WHERE email = 'john@gmail.com'",
    "SELECT CASE WHEN email LIKE 'a%' THEN 1 ELSE 0 END AS x FROM users",
    "SELECT length(email) AS size FROM users",
    "SELECT id FROM users WHERE email = 'a@b.com'",
    "SELECT id FROM users JOIN contacts c ON users.email = c.email",
    "SELECT id FROM users HAVING email = 'a@b.com'",
    "SELECT email FROM users ORDER BY email",
    "SELECT COUNT(email) OVER (PARTITION BY email) FROM users",
    "SELECT id FROM users JOIN contacts USING (email)",
    "SELECT id FROM users GROUP BY lower(email)",
    "SELECT count(*) FROM users u JOIN (SELECT email FROM contacts) c ON u.email = c.email",
    "SELECT sum(email) FROM users",
  ]) {
    const result = analyzeQuery(query, "postgresql", strict);
    assert.equal(result.ok, false, query);
    if (!result.ok) {
      assert.match(result.error, /masked or hashed column/);
      assert.match(result.error, /filter, join, sort or compute/);
      assert.match(result.hint, /select each masked or hashed column directly/i);
      assert.match(result.hint, /Restrict masked columns/);
    }
  }
});

test("masked-column restrictions cover SQL dialects, CTEs, and UNION branches", () => {
  for (const engine of ["postgresql", "mysql", "sqlite"] as const) {
    assert.equal(
      rejected("SELECT id FROM users WHERE email = 'a@b.com'", strict, engine),
      true,
      engine,
    );
  }
  assert.equal(
    rejected("WITH g(e) AS (VALUES ('x')) SELECT id FROM users JOIN g ON users.email = g.e"),
    true,
    "CTE VALUES join predicate",
  );
  assert.equal(
    rejected("WITH x AS (SELECT email AS e FROM users) SELECT e FROM x WHERE e LIKE 'a%'"),
    true,
    "CTE output alias in predicate",
  );
  assert.equal(
    rejected("SELECT e FROM (SELECT email AS e FROM users) x WHERE e LIKE 'a%'"),
    true,
    "subquery output alias in predicate",
  );
  assert.equal(
    rejected("WITH x AS (SELECT email AS e FROM users) SELECT e FROM x"),
    false,
    "direct select of CTE output alias",
  );
  assert.equal(
    rejected("SELECT email FROM users UNION ALL SELECT id FROM users"),
    false,
    "direct select in either UNION ALL branch",
  );
  assert.equal(
    rejected("SELECT id FROM users UNION SELECT id FROM users WHERE email LIKE 'a%'"),
    true,
    "predicate in UNION branch",
  );
});

test("set operations that compare rows and positional ORDER BY cannot use masked columns", () => {
  for (const engine of ["postgresql", "mysql"] as const) {
    for (const query of [
      // UNION removes duplicates, so the row count reveals whether the literal email exists.
      "SELECT email FROM users UNION SELECT 'a@b.com'",
      "SELECT email FROM users INTERSECT SELECT email FROM leads",
      "SELECT id FROM users EXCEPT SELECT id FROM users WHERE email LIKE 'a%'",
      "SELECT * FROM users UNION SELECT * FROM admins",
      "SELECT email FROM users ORDER BY 1",
      "SELECT id, email AS e FROM users ORDER BY 2 DESC",
      "SELECT id FROM users WHERE id IN (SELECT email FROM a INTERSECT SELECT email FROM b)",
    ]) {
      assert.equal(rejected(query, strict, engine), true, `${engine}: ${query}`);
    }
    for (const query of [
      "SELECT email FROM users UNION ALL SELECT email FROM leads",
      "SELECT id FROM users UNION SELECT id FROM orders",
      "SELECT id, email FROM users ORDER BY 1",
      "SELECT * FROM users UNION ALL SELECT * FROM admins",
    ]) {
      assert.equal(rejected(query, strict, engine), false, `${engine}: ${query}`);
    }
  }
  const disabled = { ...strict, restrictMaskedColumns: false };
  assert.equal(rejected("SELECT email FROM users UNION SELECT 'a@b.com'", disabled), false);
});

test("setting can be disabled, explicit allow rules are exempt, and mask rules apply in Full", () => {
  const disabled = { ...strict, restrictMaskedColumns: false };
  assert.equal(rejected("SELECT id FROM users WHERE email = 'a@b.com'", disabled), false);

  const allowed = policy("strict", [{ table: "users", column: "email", action: "allow" }]);
  assert.equal(rejected("SELECT id FROM users WHERE email = 'a@b.com'", allowed), false);

  const fullWithMaskRule = policy("full", [{ table: "users", column: "email", action: "mask" }]);
  assert.equal(rejected("SELECT id FROM users WHERE email = 'a@b.com'", fullWithMaskRule), true);
  const hashRule = policy("strict", [{ table: "users", column: "email", action: "hash" }]);
  assert.equal(rejected("SELECT id FROM users WHERE email = 'a@b.com'", hashRule), true);
  assert.equal(
    rejected("SELECT id FROM users WHERE email = 'a@b.com'", policy("full")),
    false,
    "Full mode without rules continues to skip analysis",
  );
  assert.equal(policyFromStorage("strict", JSON.stringify({})).restrictMaskedColumns, true);
  assert.deepEqual(policyFromStorage("strict", JSON.stringify({})).hiddenTables, []);
});

test("unparseable SQL is rejected whenever the policy blocks a column, and allowed when nothing is blocked", () => {
  const query = "SELECT id FROM users WHERE tsv @@@ weird_operator";
  assert.equal(rejected(query, strict), true);
  // Balanced blocks password and token columns by default, so the parser's blind spot could hide them.
  assert.equal(rejected(query, balanced), true);
  assert.equal(analyzeQuery(query, "postgresql", withoutBlocks(balanced)).ok, true);
});

test("hidden tables are rejected throughout parsed SQL across supported dialects", () => {
  const hidden = withHiddenTables(balanced, ["secret_data"]);
  const queries = [
    "SELECT * FROM secret_data",
    "SELECT * FROM public.users JOIN secret_data s ON s.user_id = users.id",
    "SELECT id FROM users WHERE id IN (SELECT user_id FROM secret_data)",
    "WITH visible AS (SELECT * FROM secret_data) SELECT * FROM visible",
    "SELECT id FROM users UNION ALL SELECT id FROM secret_data",
    "EXPLAIN SELECT * FROM secret_data",
  ];
  for (const engine of ["postgresql", "mysql", "sqlite"] as const) {
    for (const query of queries) {
      const result = analyzeQuery(query, engine, hidden);
      assert.equal(result.ok, false, `${engine}: ${query}`);
      if (!result.ok) {
        assert.equal(
          result.error,
          "The query references a table that is not available to AI clients.",
        );
        assert.equal(result.hint, "Use get_database_schema to list the tables you can query.");
        assert.equal(result.error.includes("secret_data"), false);
      }
    }
  }
});

test("hidden table matching respects schema qualification and accepts unqualified rules", () => {
  const salesOnly = withHiddenTables(balanced, ["sales.orders"]);
  assert.equal(analyzeQuery("SELECT * FROM sales.orders", "postgresql", salesOnly).ok, false);
  assert.equal(analyzeQuery("SELECT * FROM public.orders", "postgresql", salesOnly).ok, true);
  const allSchemas = withHiddenTables(balanced, ["orders"]);
  assert.equal(analyzeQuery("SELECT * FROM sales.orders", "postgresql", allSchemas).ok, false);
});

test("a CTE named like a hidden table is allowed when it does not read that table", () => {
  const hidden = withHiddenTables(balanced, ["secret_data"]);
  assert.equal(
    analyzeQuery(
      "WITH secret_data AS (SELECT id FROM users) SELECT * FROM secret_data",
      "postgresql",
      hidden,
    ).ok,
    true,
  );
  assert.equal(
    analyzeQuery(
      "WITH secret_data AS (SELECT id FROM users) SELECT * FROM public.secret_data",
      "postgresql",
      hidden,
    ).ok,
    false,
    "schema-qualified base table must not be mistaken for an unqualified CTE",
  );
  assert.equal(
    analyzeQuery(
      "WITH secret_data AS (SELECT id FROM sales.secret_data) SELECT * FROM secret_data",
      "postgresql",
      hidden,
    ).ok,
    false,
    "a CTE body reading a hidden base table is rejected",
  );
});

test("hidden table policies reject parse failures in every mode but do not change empty policies", () => {
  const query = "SELECT id FROM users WHERE tsv @@@ weird_operator";
  for (const engine of ["postgresql", "mysql", "sqlite"] as const) {
    for (const mode of ["balanced", "full"] as const) {
      assert.equal(
        analyzeQuery(query, engine, withHiddenTables(policy(mode), ["hidden"])).ok,
        false,
        `${engine} ${mode}`,
      );
    }
    assert.equal(
      analyzeQuery(query, engine, withoutBlocks(balanced)).ok,
      true,
      `${engine} without blocks or hidden tables`,
    );
  }
  assert.equal(
    analyzeQuery("SELECT * FROM hidden", "postgresql", withHiddenTables(policy("full"), ["hidden"]))
      .ok,
    false,
    "Full mode must not fast-path past hidden tables",
  );
});

test("a schema-qualified hidden table also blocks metadata that names its bare table", () => {
  const hidden = withHiddenTables(balanced, ["analytics.secret_data"]);
  assert.equal(analyzeQuery("DESCRIBE secret_data", "mysql", hidden).ok, false);
  assert.equal(analyzeQuery("DESCRIBE analytics.secret_data", "mysql", hidden).ok, false);
  assert.equal(analyzeQuery("DESCRIBE orders", "mysql", hidden).ok, true);
});

test("metadata statements cannot name hidden tables and SHOW TABLES is blocked", () => {
  const hidden = withHiddenTables(balanced, ["secret_data"]);
  for (const query of [
    "DESCRIBE secret_data",
    "SHOW COLUMNS FROM `secret_data`",
    "SHOW COLUMNS FROM public.secret_data",
    "SHOW TABLES",
    "SHOW FULL TABLES",
  ]) {
    assert.equal(analyzeQuery(query, "mysql", hidden).ok, false, query);
  }
  assert.equal(analyzeQuery("SHOW TABLES", "mysql", balanced).ok, true);
});

test("MongoDB rejects a hidden collection", () => {
  const hidden = withHiddenTables(balanced, ["Secret_Data"]);
  const result = analyzeQuery(
    JSON.stringify({ collection: "secret_data", filter: {} }),
    "mongodb",
    hidden,
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, "The query references a table that is not available to AI clients.");
    assert.equal(result.hint, "Use get_database_schema to list the tables you can query.");
  }
});

test("non-SELECT statements and multiple statements are rejected", () => {
  assert.equal(rejected("SELECT 1; SELECT 2", balanced), true);
});

test("Strict rejects whole-row references that bypass column rules", () => {
  assert.equal(rejected("SELECT row_to_json(u) FROM users u"), true);
  assert.equal(rejected("SELECT to_jsonb(u.*) FROM users u"), true);
  assert.equal(rejected("SELECT row_to_json(u) FROM users u", balanced), false);
});

test("computed output columns inherit the action of the columns they read", () => {
  assert.equal(
    analyzeQuery(
      "SELECT id, lower(email) AS e, concat(first_name, ' ', last_name) AS who FROM users",
      "postgresql",
      strict,
    ).ok,
    false,
    "computed masked-column output is rejected when restrictions are enabled",
  );
  const result = analyzeQuery(
    "SELECT id, lower(email) AS e, concat(first_name, ' ', last_name) AS who FROM users",
    "postgresql",
    { ...strict, restrictMaskedColumns: false },
  );
  assert.ok(result.ok);
  assert.deepEqual(
    result.positional?.map((decision) => decision.action),
    ["allow", "mask", "mask"],
  );
  assert.equal(result.derived.get("e")?.action, "mask");
  assert.equal(result.derived.get("who")?.category, "name");
});

test("aliases defined in CTEs and subqueries carry their action to the outer query", () => {
  const cte = analyzeQuery(
    "WITH x AS (SELECT first_name AS a FROM users) SELECT a FROM x",
    "postgresql",
    strict,
  );
  assert.ok(cte.ok);
  assert.equal(cte.positional?.[0]?.action, "mask");

  const sub = analyzeQuery("SELECT t.e FROM (SELECT email AS e FROM users) t", "mysql", strict);
  assert.ok(sub.ok);
  assert.equal(sub.positional?.[0]?.action, "mask");
});

test("UNION merges actions per output position", () => {
  const result = analyzeQuery(
    "SELECT name FROM products UNION ALL SELECT first_name FROM users",
    "postgresql",
    strict,
  );
  assert.ok(result.ok);
  assert.equal(result.positional?.[0]?.action, "mask");
});

test("table-specific rules resolve aliases and leave other tables alone", () => {
  const p = policy("balanced", [{ table: "customers", column: "notes", action: "block" }]);
  assert.equal(rejected("SELECT id FROM customers c WHERE c.notes LIKE 'a%'", p), true);
  assert.equal(rejected("SELECT id FROM public.customers WHERE notes LIKE 'a%'", p), true);
  assert.equal(rejected("SELECT id FROM orders WHERE notes LIKE 'a%'", p), false);
});

test("an explicit allow rule overrides name detection", () => {
  const p = policy("strict", [{ table: "users", column: "password_hint", action: "allow" }]);
  assert.equal(rejected("SELECT id FROM users WHERE password_hint = 'x'", p), false);
  assert.equal(rejected("SELECT id FROM admins WHERE password_hint = 'x'", p), true);
});

test("Full mode without rules skips analysis", () => {
  const full = policy("full");
  assert.equal(analyzeQuery("SELECT password_hash FROM users", "postgresql", full).ok, true);
});

test("MongoDB filters and sorts on blocked or masked fields are rejected", () => {
  assert.equal(
    analyzeQuery(
      JSON.stringify({ collection: "users", filter: { password: { $regex: "^a" } } }),
      "mongodb",
      strict,
    ).ok,
    false,
  );
  assert.equal(
    analyzeQuery(
      JSON.stringify({ collection: "users", filter: { $and: [{ "auth.api_key": "x" }] } }),
      "mongodb",
      strict,
    ).ok,
    false,
  );
  assert.equal(
    analyzeQuery(
      JSON.stringify({ collection: "users", sort: { password_hash: 1 } }),
      "mongodb",
      strict,
    ).ok,
    false,
  );
  assert.equal(
    analyzeQuery(
      JSON.stringify({ collection: "users", filter: { email: "a@b.com" } }),
      "mongodb",
      strict,
    ).ok,
    false,
  );
  assert.equal(
    analyzeQuery(JSON.stringify({ collection: "users", sort: { email: 1 } }), "mongodb", strict).ok,
    false,
  );
  assert.equal(
    analyzeQuery(JSON.stringify({ collection: "users", filter: { email: "a@b.com" } }), "mongodb", {
      ...strict,
      restrictMaskedColumns: false,
    }).ok,
    true,
  );
});

test("functions that run SQL from strings, export tables or read files are rejected", () => {
  const withHidden = { ...balanced, hiddenTables: ["secrets"] };
  for (const query of [
    "SELECT query_to_xml('select password_hash from users', true, false, '')",
    "SELECT pg_catalog.query_to_xml('select 1', true, false, '')",
    "SELECT table_to_xml('users', true, false, '')",
    "SELECT ts_stat('select tsv from secrets')",
    "SELECT database_to_xml(true, false, '')",
  ]) {
    assert.equal(rejected(query, strict), true, `strict: ${query}`);
    assert.equal(rejected(query, withHidden), true, `hidden tables: ${query}`);
  }
  assert.equal(rejected("SELECT LOAD_FILE('/etc/passwd')", strict, "mysql"), true);
  assert.equal(
    rejected("SELECT upper(status) AS s FROM orders", strict),
    false,
    "ordinary functions",
  );
});

test("strict mode hint says the privacy mode is global and offers a rewrite", () => {
  const strictPolicy = policyFromStorage("strict", null);
  const result = analyzeQuery(
    "SELECT status, region, COUNT(*) FROM runs GROUP BY GROUPING SETS ((status), (region), ())",
    "postgresql",
    strictPolicy,
  );
  assert.equal(result.ok, false);
  assert.match(result.hint, /global, not per connection/);
  assert.match(result.hint, /UNION ALL/);
  assert.doesNotMatch(result.hint, /this connection/);
});
