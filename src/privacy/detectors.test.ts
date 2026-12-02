import assert from "node:assert/strict";
import test from "node:test";

import {
  detectCategoryByName,
  detectCategoryByValue,
  luhnValid,
  nameSegments,
} from "./detectors.ts";

test("nameSegments splits snake, camel and dotted names", () => {
  assert.deepEqual(nameSegments("userEmailAddress"), ["user", "email", "address"]);
  assert.deepEqual(nameSegments("password_hash"), ["password", "hash"]);
  assert.deepEqual(nameSegments("profile.APIKey"), ["profile", "api", "key"]);
});

test("column names map to PII categories", () => {
  const cases: [string, ReturnType<typeof detectCategoryByName>][] = [
    ["email", "email"],
    ["contact_email", "email"],
    ["emailAddress", "email"],
    ["phone", "phone"],
    ["mobile_number", "phone"],
    ["password_hash", "password"],
    ["hashedPassword", "password"],
    ["api_key", "token"],
    ["refresh_token", "token"],
    ["client_secret", "token"],
    ["stripe_secret_key", "token"],
    ["ssn", "national_id"],
    ["national_id", "national_id"],
    ["tax_id", "national_id"],
    ["passport_number", "national_id"],
    ["card_number", "financial"],
    ["iban", "financial"],
    ["bank_account_number", "financial"],
    ["street_address", "address"],
    ["ip_address", "address"],
    ["first_name", "name"],
    ["customerName", "name"],
  ];
  for (const [column, expected] of cases)
    assert.equal(detectCategoryByName(column), expected, column);
});

test("metadata and reference columns are not treated as PII", () => {
  for (const column of [
    "id",
    "name",
    "title",
    "status",
    "metadata",
    "email_verified",
    "is_email_confirmed",
    "password_updated_at",
    "token_count",
    "max_tokens",
    "phone_type",
    "address_id",
    "user_id",
    "email_domain",
    "account_notes",
    "order_number",
    "address_state",
    "created_at",
  ]) {
    assert.equal(detectCategoryByName(column), null, column);
  }
});

test("value patterns detect high-confidence PII and skip ordinary values", () => {
  assert.equal(detectCategoryByValue("reach me at john@gmail.com"), "email");
  assert.equal(detectCategoryByValue("+8801712345678"), "phone");
  assert.equal(detectCategoryByValue("(555) 123-4567"), "phone");
  assert.equal(detectCategoryByValue("4111 1111 1111 1111"), "financial");
  assert.equal(detectCategoryByValue("4111111111111111"), "financial");
  assert.equal(detectCategoryByValue("GB82 WEST 1234 5698 7654 32"), "financial");
  assert.equal(detectCategoryByValue("123-45-6789"), "national_id");
  assert.equal(detectCategoryByValue("sk_live_51HxQwErTyUiOpAsDf"), "token");
  assert.equal(
    detectCategoryByValue(
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    ),
    "token",
  );
  assert.equal(
    detectCategoryByValue("$2b$12$KIXQJ1rC0X8nH0xqY1vL1eW6nB3hY7kJ8mN9pQ2rS3tU4vW5xY6zA"),
    "password",
  );

  for (const ordinary of [
    "2024-01-15",
    "2024-01-15 10:30:00",
    "1717000000000", // epoch ms
    "1234567890123456789", // snowflake id
    "4111111111111112", // fails Luhn
    "version 1.2.3",
    "ORDER-12345",
    "hello world",
  ]) {
    assert.equal(detectCategoryByValue(ordinary), null, ordinary);
  }
});

test("luhn check", () => {
  assert.equal(luhnValid("4111111111111111"), true);
  assert.equal(luhnValid("4111111111111112"), false);
});

test("examples shown in the privacy settings match the detectors", async () => {
  const { CATEGORY_EXAMPLES } = await import("./constants.ts");
  for (const [category, examples] of Object.entries(CATEGORY_EXAMPLES)) {
    for (const column of examples.columns)
      assert.equal(detectCategoryByName(column), category, `${category}: ${column}`);
  }
  assert.equal(detectCategoryByValue("name@example.com"), "email");
  assert.equal(detectCategoryByValue("(555) 123-4567"), "phone");
  assert.equal(detectCategoryByValue("123-45-6789"), "national_id");
});
