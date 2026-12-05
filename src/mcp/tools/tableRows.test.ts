import assert from "node:assert/strict";
import test from "node:test";

import { normalizeTableRows } from "./tableRows.ts";

test("accepts lower-case and upper-case column names from drivers", () => {
  assert.deepEqual(
    normalizeTableRows([
      { table_name: "orders", table_type: "BASE TABLE" },
      { TABLE_NAME: "users", TABLE_TYPE: "VIEW" },
    ]),
    [
      { table_name: "orders", table_type: "BASE TABLE" },
      { table_name: "users", table_type: "VIEW" },
    ],
  );
});

test("drops rows without a usable table name", () => {
  assert.deepEqual(
    normalizeTableRows([{ table_name: null }, { table_name: "" }, { TABLE_NAME: "kept" }]),
    [{ table_name: "kept", table_type: null }],
  );
});

test("a missing table type becomes null rather than undefined", () => {
  assert.deepEqual(normalizeTableRows([{ table_name: "t" }]), [
    { table_name: "t", table_type: null },
  ]);
});
