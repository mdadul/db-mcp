import { eq } from "drizzle-orm";

import { db } from "../../db/client.ts";
import { databaseConnections } from "../../db/schema.ts";
import { sanitizeErrorMessage, scanText } from "../../privacy/engine.ts";
import { decideColumn, tableMatches } from "../../privacy/rules.ts";
import { getGlobalPolicy } from "../../privacy/store.ts";
import { getExecutor } from "../../services/connPool.ts";
import type { DbConfig } from "../../services/dbExecutor.ts";
import { parseRedshiftDistKey, splitQualifiedTableName } from "./redshiftMeta.ts";
import { parseMysqlEnumValues, schemaFallbackHint } from "./schemaNotes.ts";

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
    /** MySQL only: the COLUMN_COMMENT and full COLUMN_TYPE (which lists enum values). */
    column_comment?: string | null;
    column_type?: string | null;
  }

  interface ColumnNote {
    column_name: string;
    column_comment: string | null;
    enum_values: string | null;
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
  /** Documented meaning of each column: the owner's comment and, for enums, the allowed values. */
  const notes = new Map<string, { comment?: string; enum_values?: string[] }>();
  /** Set when an optional lookup (Redshift sort and dist keys) fails; columns are still returned. */
  let redshiftMetaFailed = false;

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
            .catch(() => {
              redshiftMetaFailed = true;
              return [];
            }),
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
            `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length,
                    column_comment, column_type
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
        for (const column of columns) {
          const note: { comment?: string; enum_values?: string[] } = {};
          if (column.column_comment) note.comment = column.column_comment;
          const values = parseMysqlEnumValues(column.column_type);
          if (values) note.enum_values = values;
          if (Object.keys(note).length > 0) notes.set(column.column_name, note);
        }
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
      default: {
        const [pgColumns, pgIndexes, pgForeignKeys, pgNotes] = await Promise.all([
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
          // Column comments (COMMENT ON COLUMN) and enum labels, in declared order. Labels are
          // joined with the unit separator, which cannot appear in an identifier.
          executor.query<ColumnNote>(
            `SELECT a.attname AS column_name,
                    col_description(c.oid, a.attnum) AS column_comment,
                    CASE WHEN t.typtype = 'e' THEN (
                      SELECT string_agg(e.enumlabel, chr(31) ORDER BY e.enumsortorder)
                      FROM pg_enum e WHERE e.enumtypid = t.oid
                    ) END AS enum_values
             FROM pg_attribute a
             JOIN pg_class     c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_type      t ON t.oid = a.atttypid
             WHERE c.relname = $1 AND n.nspname = 'public'
               AND a.attnum > 0 AND NOT a.attisdropped`,
            [tableName],
          ),
        ]);
        columns = pgColumns;
        indexes = pgIndexes;
        foreignKeys = pgForeignKeys;
        for (const note of pgNotes) {
          const entry: { comment?: string; enum_values?: string[] } = {};
          if (note.column_comment) entry.comment = note.column_comment;
          if (note.enum_values) entry.enum_values = note.enum_values.split("\u001f");
          if (Object.keys(entry).length > 0) notes.set(note.column_name, entry);
        }
        break;
      }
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
      hint: schemaFallbackHint(conn.type, tableName),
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
    // Raw MySQL-only fields are folded into `comment` and `enum_values` below.
    const { column_comment: _comment, column_type: _type, ...base } = column;
    const name = conn.type === "mongodb" ? scanText(policy, base.column_name) : base.column_name;
    const decision = decideColumn(policy, [tableName], base.column_name);
    const note = notes.get(base.column_name);
    return {
      ...base,
      column_name: name,
      column_default:
        typeof base.column_default === "string"
          ? scanText(policy, base.column_default)
          : base.column_default,
      ...(note?.comment ? { comment: scanText(policy, note.comment) } : {}),
      ...(note?.enum_values
        ? { enum_values: note.enum_values.map((value) => scanText(policy, value)) }
        : {}),
      ...(decision.action === "allow" ? {} : { privacy: decision.action }),
    };
  });
  const hasProtected = protectedColumns.some((column) => "privacy" in column);
  const notesOut = redshiftMetaFailed
    ? "Sort and distribution keys could not be read from SVV_TABLE_INFO, so they are missing from indexes. Columns are complete."
    : undefined;
  const hasNotes = protectedColumns.some(
    (column) => "comment" in column || "enum_values" in column,
  );

  return JSON.stringify({
    database: conn.name,
    type: conn.type,
    privacy_mode: policy.mode,
    table: tableName,
    columns: protectedColumns,
    indexes,
    foreignKeys,
    ...(notesOut ? { notes: notesOut } : {}),
    hint:
      conn.type === "mongodb" && columns.length === 0
        ? "This collection is empty (or the field sample was too small to infer any columns). Confirm the collection name via get_database_schema."
        : `Use execute_read_query to query this table.${
            hasNotes
              ? " Columns with 'comment' or 'enum_values' document what their values mean; check them before interpreting status or type codes."
              : " No column comments are stored, so confirm what codes mean with the user before interpreting them."
          }${
            hasProtected
              ? " Columns with privacy 'block' can be selected directly in the outer SELECT list and return masked values, but cannot be filtered, joined, grouped, sorted or computed on; 'mask' and 'hash' columns return protected values."
              : ""
          }`,
  });
}
