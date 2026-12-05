import assert from "node:assert/strict";
import test from "node:test";

import type { ResultField } from "@server/services/dbExecutor.ts";

import { capResponseSize, sanitizeErrorMessage, sanitizeResult } from "./engine.ts";
import { maskEmail, maskPhone } from "./maskers.ts";
import {
  policyFromStorage,
  type ColumnRule,
  type PrivacyMode,
  type PrivacyPolicy,
} from "./policy.ts";
import { analyzeQuery } from "./sqlAnalysis.ts";

process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function policy(
  mode: PrivacyMode,
  columnRules: ColumnRule[] = [],
  overrides: Partial<PrivacyPolicy> = {},
): PrivacyPolicy {
  return { ...policyFromStorage(mode, null), columnRules, ...overrides };
}

const field = (
  name: string,
  table: string | null = null,
  column: string | null = null,
): ResultField => ({
  name,
  table,
  column,
});

const users = [
  {
    id: 101,
    name: "John Smith",
    email: "john@gmail.com",
    phone: "+8801712345678",
    password_hash: "$2b$12$KIXQJ1rC0X8nH0xqY1vL1eW6nB3hY7kJ8mN9pQ2rS3tU4vW5xY6zA",
    notes: "call +8801712345678 or mail sarah@mail.com",
  },
];
const userFields = [
  field("id", "users", "id"),
  field("name", "users", "name"),
  field("email", "users", "email"),
  field("phone", "users", "phone"),
  field("password_hash", "users", "password_hash"),
  field("notes", "users", "notes"),
];

test("masks match the documented formats", () => {
  assert.equal(maskEmail("john@gmail.com"), "j***@gmail.com");
  assert.equal(maskPhone("+8801712345678"), "+8801****78");
});

test("Strict masks PII columns, returns blocked ones masked and scans free text", () => {
  const result = sanitizeResult(policy("strict"), users, userFields);
  assert.deepEqual(result.columns, ["id", "name", "email", "phone", "password_hash", "notes"]);
  const [row] = result.rows;
  assert.equal(row!.id, 101);
  assert.equal(row!.name, "John Smith", "bare 'name' is not assumed to be a person");
  assert.equal(row!.email, "j***@gmail.com");
  assert.equal(row!.phone, "+8801****78");
  assert.equal(row!.password_hash, "********");
  assert.equal(row!.notes, "call +8801****78 or mail s***@mail.com");
  assert.equal(result.report.maskedValues, 3);
  assert.deepEqual(result.report.valueDetections, { phone: 1, email: 1 });
  assert.deepEqual(
    result.report.columns.map((column) => [column.name, column.action]),
    [
      ["email", "mask"],
      ["phone", "mask"],
      ["password_hash", "block"],
    ],
  );
});

test("Full mode returns original values but still applies manual rules", () => {
  const full = policy("full", [{ table: "users", column: "password_hash", action: "block" }]);
  const result = sanitizeResult(full, users, userFields);
  const [row] = result.rows;
  assert.equal(row!.email, "john@gmail.com");
  assert.equal(row!.notes, users[0]!.notes);
  assert.equal(row!.password_hash, "********");
});

test("aliases cannot bypass rules: origin metadata identifies the source column", () => {
  const result = sanitizeResult(
    policy("strict"),
    [{ contact: "john@gmail.com", secret_stuff: "x" }],
    [field("contact", "users", "email"), field("secret_stuff", "users", "password_hash")],
  );
  assert.deepEqual(result.rows, [{ contact: "j***@gmail.com", secret_stuff: "********" }]);
});

test("blocked values keep their category mask, and unknown categories are fully masked", () => {
  const p = policy("strict", [{ table: "users", column: "internal_code", action: "block" }]);
  const result = sanitizeResult(
    p,
    [
      {
        card_number: "4111 1111 1111 1111",
        ssn: "123-45-6789",
        internal_code: "AB-1234",
        api_key: null,
      },
    ],
    [
      field("card_number", "users", "card_number"),
      field("ssn", "users", "ssn"),
      field("internal_code", "users", "internal_code"),
      field("api_key", "users", "api_key"),
    ],
  );
  assert.deepEqual(result.rows, [
    { card_number: "****1111", ssn: "****89", internal_code: "********", api_key: null },
  ]);
  assert.deepEqual(
    result.report.columns.map((column) => column.action),
    ["block", "block", "block", "block"],
  );
});

test("hidden origin tables remove output columns as defense in depth", () => {
  const result = sanitizeResult(
    policy("full", [], { hiddenTables: ["sales.orders"] }),
    [{ id: 7, note: "private" }],
    [field("id", "sales.orders", "id"), field("note", "sales.orders", "note")],
  );
  assert.deepEqual(result.rows, [{}]);
  assert.deepEqual(result.columns, []);
  assert.deepEqual(
    result.report.columns.map(({ name, action, reason }) => ({ name, action, reason })),
    [
      { name: "id", action: "block", reason: "rule" },
      { name: "note", action: "block", reason: "rule" },
    ],
  );
});

test("computed columns without origin use the query analysis", () => {
  const p = policy("strict");
  const analysis = analyzeQuery(
    "SELECT concat(first_name, ' ', last_name) AS who FROM users",
    "postgresql",
    { ...p, restrictMaskedColumns: false },
  );
  assert.ok(analysis.ok);
  const result = sanitizeResult(p, [{ who: "John Smith" }], [field("who")], analysis);
  assert.deepEqual(result.rows, [{ who: "J*** S***" }]);
});

test("hash is keyed and stable, so equal values stay comparable", () => {
  const p = policy("strict", [{ table: null, column: "email", action: "hash" }]);
  const rows = [{ email: "a@b.com" }, { email: "a@b.com" }, { email: "c@d.com" }];
  const result = sanitizeResult(p, rows, [field("email", "users", "email")]);
  const [first, second, third] = result.rows.map((row) => row.email as string);
  assert.match(first!, /^hmac:[0-9a-f]{20}$/);
  assert.equal(first, second);
  assert.notEqual(first, third);
});

test("an explicit allow rule disables masking and value scanning for that column", () => {
  const p = policy("strict", [{ table: "users", column: "email", action: "allow" }]);
  const result = sanitizeResult(
    p,
    [{ email: "john@gmail.com" }],
    [field("email", "users", "email")],
  );
  assert.deepEqual(result.rows, [{ email: "john@gmail.com" }]);
});

test("nested JSON and MongoDB documents are sanitized by key and value", () => {
  const p = policy("strict", [{ table: null, column: "profile.nickname", action: "mask" }]);
  const rows = [
    {
      _id: "1",
      profile: {
        email: "john@gmail.com",
        nickname: "Johnny",
        password: "hunter2",
        bio: "token sk_live_abcdefghijklmnop",
      },
      settings: '{"api_key":"abc123","theme":"dark"}',
    },
  ];
  const result = sanitizeResult(p, rows, [field("_id"), field("profile"), field("settings")]);
  assert.deepEqual(result.rows[0], {
    _id: "1",
    profile: {
      email: "j***@gmail.com",
      nickname: "J***",
      password: "********",
      bio: "token ********",
    },
    settings: '{"api_key":"********","theme":"dark"}',
  });
  assert.equal(result.report.blockedNestedFields, 2);
});

test("Balanced allows names and masks national IDs instead of blocking", () => {
  const p = policy("balanced");
  const result = sanitizeResult(
    p,
    [{ first_name: "John", ssn: "123-45-6789" }],
    [field("first_name", "people", "first_name"), field("ssn", "people", "ssn")],
  );
  assert.deepEqual(result.rows, [{ first_name: "John", ssn: "****89" }]);
});

test("driver errors that echo values are redacted", () => {
  const p = policy("strict");
  assert.equal(
    sanitizeErrorMessage('[22P02] invalid input syntax for type integer: "john@gmail.com"', p),
    '[22P02] invalid input syntax for type integer: "[REDACTED]"',
  );
  assert.equal(
    sanitizeErrorMessage(
      "[ER_TRUNCATED_WRONG_VALUE] Truncated incorrect DOUBLE value: 'Sarah Connor'",
      p,
    ),
    "[ER_TRUNCATED_WRONG_VALUE] Truncated incorrect DOUBLE value: '[REDACTED]'",
  );
  assert.equal(
    sanitizeErrorMessage('column "emial" does not exist', p),
    'column "emial" does not exist',
    "identifiers stay readable",
  );
  assert.match(sanitizeErrorMessage("failed near a@b.com", p), /a\*\*\*@b\.com/);
});

test("response size cap drops trailing rows", () => {
  const rows = Array.from({ length: 10 }, (_, index) => ({ id: index, text: "x".repeat(100) }));
  const capped = capResponseSize(rows, 500);
  assert.equal(capped.truncated, true);
  assert.ok(capped.rows.length > 0 && capped.rows.length < 10);
  assert.ok(Buffer.byteLength(JSON.stringify(capped.rows)) <= 500);
  assert.deepEqual(capResponseSize(rows, 1_000_000), { rows, truncated: false });
});

test("a corrupt stored policy falls back to Strict", () => {
  assert.equal(policyFromStorage("full", "{not json").mode, "strict");
  assert.equal(
    policyFromStorage("full", JSON.stringify({ limits: { maxRows: -5 } })).mode,
    "strict",
  );
  assert.equal(policyFromStorage("bogus", null).mode, "strict");
  assert.equal(policyFromStorage("balanced", null).limits.maxRows, 1000);
  assert.deepEqual(
    policyFromStorage("balanced", JSON.stringify({ columnRules: [] })).hiddenTables,
    [],
  );
});
