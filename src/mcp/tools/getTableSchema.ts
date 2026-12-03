import { eq } from "drizzle-orm";

import { db } from "../../db/client.ts";
import { databaseConnections } from "../../db/schema.ts";
import { sanitizeErrorMessage, scanText } from "../../privacy/engine.ts";
import { decideColumn, tableMatches } from "../../privacy/rules.ts";
import { getGlobalPolicy } from "../../privacy/store.ts";
import { getExecutor } from "../../services/connPool.ts";
import type { DbConfig } from "../../services/dbExecutor.ts";
import { parseRedshiftDistKey, splitQualifiedTableName } from "./redshiftMeta.ts";

/** Row shapes returned by the SQLite PRAGMA queries and the MongoDB index listing. */
interface PragmaColumn {
  name: string;
  type: string | null;
  notnull: number;
  dflt_value: string | null;
}

interface PragmaForeignKey {
  table: string;
  from: string;
  to: string;
}

interface PragmaIndex {
  name: string;
  unique: number;
  origin: string;
}

interface MongoIndex {
  index_name: string;
  column_name: string;
  is_unique: boolean;
  is_primary: boolean;
}

export async function getTableSchema(databaseId: string, tableName: string): Promise<string> {
  const [conn] = await db
    .select()
    .from(databaseConnections)
    .where(eq(databaseConnections.id, databaseId));

  if (!conn)
    return JSON.stringify({
      error: `Database "${databaseId}" not found.`,
      hint: "Call list_databases to get valid database_id values.",
    });
  if (conn.status !== "enabled")
    return JSON.stringify({
      error: `Database "${conn.name}" is disabled.`,
      hint: "Ask the user to enable the database in DB MCP (Connections) before querying.",
    });

  const policy = await getGlobalPolicy();
  if (policy.hiddenTables.some((hidden) => tableMatches(hidden, tableName))) {
    if (conn.type === "mongodb") {
      return JSON.stringify({
        database: conn.name,
        type: conn.type,
        privacy_mode: policy.mode,
        table: tableName,
        columns: [],
        indexes: [],
        foreignKeys: [],
        hint: "This collection is empty (or the field sample was too small to infer any columns). Confirm the collection name via get_database_schema.",
      });
    }
    return JSON.stringify({
      error: `Table "${tableName}" not found in database "${conn.name}".`,
      hint: "Call get_database_schema to list available table names.",
    });
  }

  const executor = await getExecutor(conn.id, conn as DbConfig);

  interface ColumnRow {
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
    character_maximum_length: number | null;
  }

  interface IndexRow {
    index_name: string;
    column_name: string;
    is_unique: boolean;
    is_primary: boolean;
  }

  interface ForeignKeyRow {
    column_name: string;
    foreign_table: string;
    foreign_column: string;
  }

  let columns: ColumnRow[] = [];
  let indexes: IndexRow[] = [];
  let foreignKeys: ForeignKeyRow[] = [];

  try {
    switch (conn.type) {
      case "sqlite": {
        // PRAGMA table_info returns: cid, name, type, notnull, dflt_value, pk
        const pragmaColumns = await executor.query<PragmaColumn>(
          `PRAGMA table_info(${JSON.stringify(tableName)})`,
        );
        const pragmaFk = await executor.query<PragmaForeignKey>(
          `PRAGMA foreign_key_list(${JSON.stringify(tableName)})`,
        );
        const pragmaIdx = await executor.query<PragmaIndex>(
          `PRAGMA index_list(${JSON.stringify(tableName)})`,
        );

        columns = pragmaColumns.map((c) => ({
          column_name: c.name,
          data_type: c.type || "TEXT",
          is_nullable: c.notnull ? "NO" : "YES",
          column_default: c.dflt_value ?? null,
          character_maximum_length: null,
        }));
        indexes = pragmaIdx.map((i) => ({
          index_name: i.name,
          column_name: "",
          is_unique: Boolean(i.unique),
          is_primary: i.origin === "pk",
        }));
        foreignKeys = pragmaFk.map((fk) => ({
          column_name: fk.from,
          foreign_table: fk.table,
          foreign_column: fk.to,
        }));
        break;
      }
      case "redshift": {
        // PG_TABLE_DEF's CASE WHEN on the notnull column errors on Redshift; use information_schema instead.
        // SVV_TABLE_INFO has no distkey column: the dist key is parsed from diststyle (e.g. KEY(col)).
        // get_database_schema returns "schema.table", so accept that form and filter by schema.
        const { schema: rsSchema, table: rsTable } = splitQualifiedTableName(tableName);
        const schemaFilter = rsSchema ? " AND table_schema = $2" : "";
        const metaSchemaFilter = rsSchema ? " AND schema = $2" : "";
        const params = rsSchema ? [rsTable, rsSchema] : [rsTable];
        const [redshiftCols, redshiftMeta] = await Promise.all([
          executor.query<ColumnRow>(
            `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
             FROM information_schema.columns
             WHERE table_name = $1${schemaFilter}
             ORDER BY ordinal_position`,
            params,
          ),
          // Sort/dist keys are extra detail; a failure here must not hide the columns.
          executor
            .query<{ sortkey1?: string | null; diststyle?: string | null }>(
              `SELECT sortkey1, diststyle FROM SVV_TABLE_INFO WHERE "table" = $1${metaSchemaFilter}`,
              params,
            )
            .catch(() => []),
        ]);
        columns = redshiftCols;
        const meta = redshiftMeta[0] ?? {};
        // Surface sort key and dist key in the indexes field
        if (meta.sortkey1) {
          indexes.push({
            index_name: `sort_key:${meta.sortkey1}`,
            column_name: meta.sortkey1,
            is_unique: false,
            is_primary: false,
          });
        }
        const distKey = parseRedshiftDistKey(meta.diststyle);
        if (distKey) {
          indexes.push({
            index_name: `dist_key:${distKey}`,
            column_name: distKey,
            is_unique: false,
            is_primary: false,
          });
        }
        break;
      }
      case "mysql":
        [columns, indexes, foreignKeys] = await Promise.all([
          executor.query<ColumnRow>(
            `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
             FROM information_schema.columns
             WHERE table_schema = ? AND table_name = ?
             ORDER BY ordinal_position`,
            [conn.databaseName, tableName],
          ),
          executor.query<IndexRow>(
            `SELECT index_name, column_name, (non_unique = 0) as is_unique, (index_name = 'PRIMARY') as is_primary
             FROM information_schema.statistics
             WHERE table_schema = ? AND table_name = ?`,
            [conn.databaseName, tableName],
          ),
          executor.query<ForeignKeyRow>(
            `SELECT column_name, referenced_table_name as foreign_table, referenced_column_name as foreign_column
             FROM information_schema.key_column_usage
             WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL`,
            [conn.databaseName, tableName],
          ),
        ]);
        break;
      case "mongodb": {
        // No fixed schema — infer field names/types from a sample of recent documents
        const sample = await executor.query<Record<string, unknown>>(
          JSON.stringify({ op: "sample", collection: tableName, limit: 50 }),
        );
        const fieldTypes = new Map<string, Set<string>>();
        for (const doc of sample) {
          for (const [key, value] of Object.entries(doc)) {
            const bsonType =
              value === null
                ? "null"
                : Array.isArray(value)
                  ? "array"
                  : typeof value === "object"
                    ? "object"
                    : typeof value;
            const types = fieldTypes.get(key) ?? new Set<string>();
            types.add(bsonType);
            fieldTypes.set(key, types);
          }
        }
        columns = Array.from(fieldTypes.entries()).map(([column_name, types]) => ({
          column_name,
          data_type: Array.from(types).join(" | "),
          is_nullable: types.has("null") ? "YES" : "UNKNOWN",
          column_default: null,
          character_maximum_length: null,
        }));

        const mongoIndexes = await executor.query<MongoIndex>(
          JSON.stringify({ op: "listIndexes", collection: tableName }),
        );
        indexes = mongoIndexes.map((idx) => ({
          index_name: idx.index_name,
          column_name: idx.column_name,
          is_unique: Boolean(idx.is_unique),
          is_primary: Boolean(idx.is_primary),
        }));
        // MongoDB has no foreign key constraints
        foreignKeys = [];
        break;
      }
      default:
        [columns, indexes, foreignKeys] = await Promise.all([
          executor.query<ColumnRow>(
            `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
             FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = $1
             ORDER BY ordinal_position`,
            [tableName],
          ),
          executor.query<IndexRow>(
            `SELECT i.relname AS index_name, a.attname AS column_name,
                    ix.indisunique AS is_unique, ix.indisprimary AS is_primary
             FROM pg_class t
             JOIN pg_index     ix ON t.oid = ix.indrelid
             JOIN pg_class     i  ON i.oid = ix.indexrelid
             JOIN pg_attribute a  ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
             WHERE t.relname = $1 AND t.relkind = 'r'
             ORDER BY i.relname, a.attnum`,
            [tableName],
          ),
          executor.query<ForeignKeyRow>(
            `SELECT kcu.column_name, ccu.table_name AS foreign_table, ccu.column_name AS foreign_column
             FROM information_schema.table_constraints        tc
             JOIN information_schema.key_column_usage         kcu
               ON tc.constraint_name = kcu.constraint_name
             JOIN information_schema.constraint_column_usage  ccu
               ON tc.constraint_name = ccu.constraint_name
             WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_name = $1`,
            [tableName],
          ),
        ]);
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = sanitizeErrorMessage(rawMsg, policy);
    return JSON.stringify({
      error: cleanMsg,
      database: conn.name,
      table: tableName,
      columns: [],
      indexes: [],
      foreignKeys: [],
    });
  }

  if (columns.length === 0 && conn.type !== "mongodb") {
    return JSON.stringify({
      error: `Table "${tableName}" not found in database "${conn.name}".`,
      hint: "Call get_database_schema to list available table names.",
    });
  }

  // Schema output is metadata, but defaults can be literal values and MongoDB field names come
  // from sampled documents, so both pass through the privacy policy. Each column also reports the
  // action the policy applies, so the agent knows up front which columns it cannot use.
  const protectedColumns = columns.map((column) => {
    const name =
      conn.type === "mongodb" ? scanText(policy, column.column_name) : column.column_name;
    const decision = decideColumn(policy, [tableName], column.column_name);
    return {
      ...column,
      column_name: name,
      column_default:
        typeof column.column_default === "string"
          ? scanText(policy, column.column_default)
          : column.column_default,
      ...(decision.action === "allow" ? {} : { privacy: decision.action }),
    };
  });
  const hasProtected = protectedColumns.some((column) => "privacy" in column);

  return JSON.stringify({
    database: conn.name,
    type: conn.type,
    privacy_mode: policy.mode,
    table: tableName,
    columns: protectedColumns,
    indexes,
    foreignKeys,
    hint:
      conn.type === "mongodb" && columns.length === 0
        ? "This collection is empty (or the field sample was too small to infer any columns). Confirm the collection name via get_database_schema."
        : `Use execute_read_query to query this table.${
            hasProtected
              ? " Columns with privacy 'block' can be selected directly in the outer SELECT list and return masked values, but cannot be filtered, joined, grouped, sorted or computed on; 'mask' and 'hash' columns return protected values."
              : ""
          }`,
  });
}
