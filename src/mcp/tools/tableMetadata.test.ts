import assert from "node:assert/strict";
import test from "node:test";

import type { DbEngineType } from "@server/api/routes/databases/types.ts";
import type { DbExecutor } from "@server/services/dbExecutor.ts";

import { readMetadata } from "./tableMetadata.ts";

type Rows = Record<string, unknown>[];
type Route = (sql: string, params?: unknown[]) => Rows;

/**
 * A DbExecutor that answers each query from a route table, so the per-engine readers can be tested
 * without a database. The first matching route wins, so more specific routes go first.
 */
function fakeExecutor(engine: DbEngineType, routes: [needle: string, answer: Route][]): DbExecutor {
  return {
    type: engine,
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      const match = routes.find(([needle]) => sql.includes(needle));
      if (!match) throw new Error(`no route for: ${sql.slice(0, 60)}`);
      return match[1](sql, params) as T[];
    },
    queryDetailed() {
      throw new Error("not used by metadata readers");
    },
    async close() {},
  };
}

test("sqlite maps PRAGMA output to columns, indexes and foreign keys", async () => {
  const executor = fakeExecutor("sqlite", [
    [
      "PRAGMA table_info",
      () => [
        { name: "id", type: "INTEGER", notnull: 1, dflt_value: null },
        { name: "owner", type: "", notnull: 0, dflt_value: "'x'" },
      ],
    ],
    ["PRAGMA foreign_key_list", () => [{ table: "users", from: "owner", to: "id" }]],
    ["PRAGMA index_list", () => [{ name: "sqlite_autoindex_1", unique: 1, origin: "pk" }]],
  ]);
  const meta = await readMetadata("sqlite", executor, "main", "orders");
  assert.deepEqual(meta.columns, [
    {
      column_name: "id",
      data_type: "INTEGER",
      is_nullable: "NO",
      column_default: null,
      character_maximum_length: null,
    },
    {
      column_name: "owner",
      data_type: "TEXT",
      is_nullable: "YES",
      column_default: "'x'",
      character_maximum_length: null,
    },
  ]);
  assert.deepEqual(meta.indexes, [
    { index_name: "sqlite_autoindex_1", column_name: "", is_unique: true, is_primary: true },
  ]);
  assert.deepEqual(meta.foreignKeys, [
    { column_name: "owner", foreign_table: "users", foreign_column: "id" },
  ]);
});

test("mysql moves comments and enum values into notes and keeps columns plain", async () => {
  const executor = fakeExecutor("mysql", [
    [
      "information_schema.columns",
      () => [
        {
          column_name: "status",
          data_type: "enum",
          is_nullable: "NO",
          column_default: "open",
          character_maximum_length: null,
          column_comment: "Dispatch state",
          column_type: "enum('open','closed')",
        },
        {
          column_name: "notes",
          data_type: "text",
          is_nullable: "YES",
          column_default: null,
          character_maximum_length: null,
          column_comment: null,
          column_type: "text",
        },
      ],
    ],
    ["information_schema.statistics", () => []],
    ["key_column_usage", () => []],
  ]);
  const meta = await readMetadata("mysql", executor, "shop", "orders");
  assert.equal("column_comment" in (meta.columns[0] ?? {}), false, "raw comment is not a column");
  assert.deepEqual(meta.notes.get("status"), {
    comment: "Dispatch state",
    enum_values: ["open", "closed"],
  });
  assert.equal(meta.notes.has("notes"), false);
});

test("mysql scopes its queries to the connection's database", async () => {
  const seen: unknown[][] = [];
  const record: Route = (_sql, params) => {
    seen.push(params ?? []);
    return [];
  };
  const executor = fakeExecutor("mysql", [
    [
      "information_schema.columns",
      () => [
        {
          column_name: "a",
          data_type: "int",
          is_nullable: "YES",
          column_default: null,
          character_maximum_length: null,
        },
      ],
    ],
    ["information_schema.statistics", record],
    ["key_column_usage", record],
  ]);
  await readMetadata("mysql", executor, "shop", "orders");
  assert.deepEqual(seen, [
    ["shop", "orders"],
    ["shop", "orders"],
  ]);
});

test("redshift filters by schema when the table is qualified and reads sort and dist keys", async () => {
  const seen: unknown[][] = [];
  const executor = fakeExecutor("redshift", [
    [
      "information_schema.columns",
      (_sql, params) => {
        seen.push(params ?? []);
        return [
          {
            column_name: "id",
            data_type: "integer",
            is_nullable: "NO",
            column_default: null,
            character_maximum_length: null,
          },
        ];
      },
    ],
    ["SVV_TABLE_INFO", () => [{ sortkey1: "created_at", diststyle: "KEY(id)" }]],
  ]);
  const meta = await readMetadata("redshift", executor, "dev", "analytics.dispatch_runs");
  assert.deepEqual(seen, [["dispatch_runs", "analytics"]]);
  assert.deepEqual(
    meta.indexes.map((index) => index.index_name),
    ["sort_key:created_at", "dist_key:id"],
  );
  assert.equal(meta.partialNotice, undefined);
});

test("a failed Redshift key lookup keeps the columns and sets a notice", async () => {
  const executor = fakeExecutor("redshift", [
    [
      "information_schema.columns",
      () => [
        {
          column_name: "id",
          data_type: "integer",
          is_nullable: "NO",
          column_default: null,
          character_maximum_length: null,
        },
      ],
    ],
    [
      "SVV_TABLE_INFO",
      () => {
        throw new Error("svv unavailable");
      },
    ],
  ]);
  const meta = await readMetadata("redshift", executor, "dev", "orders");
  assert.equal(meta.columns.length, 1, "columns survive the failed lookup");
  assert.deepEqual(meta.indexes, []);
  assert.match(meta.partialNotice ?? "", /could not be read from SVV_TABLE_INFO/);
});

test("postgresql attaches comments and splits enum labels on the unit separator", async () => {
  const executor = fakeExecutor("postgresql", [
    [
      "col_description",
      () => [
        { column_name: "state", column_comment: "Lifecycle", enum_values: "new\u001fdone" },
        { column_name: "plain", column_comment: null, enum_values: null },
      ],
    ],
    ["pg_index", () => []],
    ["table_constraints", () => []],
    [
      "information_schema.columns",
      () => [
        {
          column_name: "state",
          data_type: "USER-DEFINED",
          is_nullable: "NO",
          column_default: null,
          character_maximum_length: null,
        },
      ],
    ],
  ]);
  const meta = await readMetadata("postgresql", executor, "db", "runs");
  assert.deepEqual(meta.notes.get("state"), { comment: "Lifecycle", enum_values: ["new", "done"] });
  assert.equal(meta.notes.has("plain"), false);
});

test("mongodb infers field types from sampled documents", async () => {
  const executor = fakeExecutor("mongodb", [
    [
      '"op":"sample"',
      () => [
        { _id: "a", tags: ["x"], deleted_at: null },
        { _id: "b", tags: [], deleted_at: "2026-01-01", meta: { a: 1 } },
      ],
    ],
    [
      "listIndexes",
      () => [{ index_name: "_id_", column_name: "_id", is_unique: true, is_primary: true }],
    ],
  ]);
  const meta = await readMetadata("mongodb", executor, "db", "events");
  const byName = new Map(meta.columns.map((column) => [column.column_name, column]));
  assert.equal(byName.get("tags")?.data_type, "array");
  assert.equal(byName.get("deleted_at")?.data_type, "null | string");
  assert.equal(byName.get("deleted_at")?.is_nullable, "YES");
  assert.equal(byName.get("meta")?.data_type, "object");
  assert.equal(byName.get("meta")?.is_nullable, "UNKNOWN");
  assert.deepEqual(meta.foreignKeys, []);
  assert.equal(meta.indexes[0]?.is_primary, true);
});
