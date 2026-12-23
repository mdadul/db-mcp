import assert from "node:assert/strict";
import test from "node:test";

import { sanitizeQuery, sanitizeToolArgs } from "./activitySanitizer.ts";

// Characterization tests: these pin what is stored in the activity log today. Cases marked
// "current behaviour" are known imperfections; a fix should change the expected value on purpose.

test("sanitizeQuery redacts string literals and keeps the SQL around them", () => {
  assert.equal(
    sanitizeQuery("SELECT * FROM users WHERE name = 'John'"),
    "SELECT * FROM users WHERE name = '[REDACTED]'",
  );
});

test("sanitizeQuery treats a doubled quote inside a literal as part of that literal", () => {
  assert.equal(sanitizeQuery("SELECT 'it''s' AS note"), "SELECT '[REDACTED]' AS note");
});

test("sanitizeQuery keeps PostgreSQL and Redshift identifiers in double quotes", () => {
  assert.equal(
    sanitizeQuery('SELECT "user_id" FROM "orders"', "postgresql"),
    'SELECT "user_id" FROM "orders"',
  );
  assert.equal(
    sanitizeQuery('SELECT "user_id" FROM "orders" WHERE "note" = \'x\'', "redshift"),
    'SELECT "user_id" FROM "orders" WHERE "note" = \'[REDACTED]\'',
  );
});

test("sanitizeQuery redacts double-quoted values on MySQL, SQLite and when the engine is unknown", () => {
  assert.equal(
    sanitizeQuery('SELECT * FROM users WHERE name = "John"', "mysql"),
    "SELECT * FROM users WHERE name = '[REDACTED]'",
  );
  assert.equal(
    sanitizeQuery('SELECT * FROM users WHERE name = "John"', "sqlite"),
    "SELECT * FROM users WHERE name = '[REDACTED]'",
  );
  assert.equal(
    sanitizeQuery('SELECT * FROM users WHERE name = "John"'),
    "SELECT * FROM users WHERE name = '[REDACTED]'",
  );
});

test("sanitizeQuery redacts a literal with a backslash-escaped quote in full", () => {
  assert.equal(
    sanitizeQuery("SELECT 1 WHERE a = 'it\\'s secret' AND b = 1", "mysql"),
    "SELECT 1 WHERE a = '[REDACTED]' AND b = 1",
  );
});

test("sanitizeQuery never stores part of an unclosed literal", () => {
  // The rest of the text is redacted, which is the safe direction for a log.
  assert.equal(sanitizeQuery("SELECT 'secret, id FROM t"), "SELECT '[REDACTED]'");
  assert.equal(
    sanitizeQuery("SELECT 'C:\\' AS path, id FROM t", "postgresql"),
    "SELECT '[REDACTED]'",
  );
});

test("sanitizeQuery redacts credential-looking assignments", () => {
  assert.equal(
    sanitizeQuery("SELECT 1 WHERE password = 'hunter2'"),
    "SELECT 1 WHERE password = [REDACTED]",
  );
});

test("sanitizeQuery redacts the password in a connection URL and keeps the host", () => {
  assert.equal(
    sanitizeQuery("postgresql://user:pass@db.example.com:5432/app"),
    "postgresql://user:[REDACTED]@db.example.com:5432/app",
  );
});

test("sanitizeToolArgs returns null for missing arguments", () => {
  assert.equal(sanitizeToolArgs(null), null);
  assert.equal(sanitizeToolArgs(undefined), null);
});

test("sanitizeToolArgs redacts sensitive keys and query text, keeping other values", () => {
  assert.equal(
    sanitizeToolArgs({ password: "x", query: "SELECT 'a'", limit: 5 }),
    '{"password":"[REDACTED]","query":"SELECT \'[REDACTED]\'","limit":5}',
  );
});

test("sanitizeToolArgs redacts a whole value under a sensitive key, even an object", () => {
  assert.equal(sanitizeToolArgs({ credentials: { user: "a" } }), '{"credentials":"[REDACTED]"}');
});

test("sanitizeToolArgs parses JSON strings before redacting", () => {
  assert.equal(sanitizeToolArgs('{"token":"t","n":1}'), '{"token":"[REDACTED]","n":1}');
});

test("sanitizeToolArgs redacts nested keys such as api_key", () => {
  assert.equal(
    sanitizeToolArgs({ filters: [{ api_key: "k", name: "ok" }] }),
    '{"filters":[{"api_key":"[REDACTED]","name":"ok"}]}',
  );
});

test("sanitizeToolArgs keeps non-JSON strings as a JSON string, redacting only credentials (current behaviour)", () => {
  // A bare string is not treated as a query, so its literals are not redacted here.
  assert.equal(sanitizeToolArgs("SELECT 'x'"), "\"SELECT 'x'\"");
  assert.equal(sanitizeToolArgs("token=abc"), '"token=[REDACTED]"');
});

test("sanitizeToolArgs caps the stored text at 2 KB with an ellipsis", () => {
  const capped = sanitizeToolArgs({ value: "x".repeat(3_000) });
  assert.ok(capped !== null);
  assert.ok(capped.endsWith("…"));
  assert.ok(new TextEncoder().encode(capped).byteLength <= 2 * 1024);
});

test("sanitizeToolArgs never splits a multi-byte character when capping", () => {
  const capped = sanitizeToolArgs({ value: "é".repeat(2_000) });
  assert.ok(capped !== null);
  assert.ok(capped.endsWith("…"));
  assert.ok(new TextEncoder().encode(capped).byteLength <= 2 * 1024);
  assert.equal(capped.includes("\uFFFD"), false);
});
