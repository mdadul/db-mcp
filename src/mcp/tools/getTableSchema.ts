import { eq } from "drizzle-orm";

import type { DbEngineType } from "../../api/routes/databases/types.ts";
import { db } from "../../db/client.ts";
import { databaseConnections } from "../../db/schema.ts";
import { sanitizeErrorMessage, scanText } from "../../privacy/engine.ts";
import type { PrivacyPolicy } from "../../privacy/policy.ts";
import { decideColumn, tableMatches } from "../../privacy/rules.ts";
import { getGlobalPolicy } from "../../privacy/store.ts";
import { getExecutor } from "../../services/connPool.ts";
import type { DbConfig, DbExecutor } from "../../services/dbExecutor.ts";
import { parseRedshiftDistKey, splitQualifiedTableName } from "./redshiftMeta.ts";
import { parseMysqlEnumValues, quoteSqliteIdentifier, schemaFallbackHint } from "./schemaNotes.ts";

// ---------------------------------------------------------------------------
// Table metadata for AI clients. Each engine has one reader that returns the same shape, so the
// privacy handling and output format below do not depend on the engine.
// ---------------------------------------------------------------------------

interface ColumnInfo {
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
  character_maximum_length: number | null;
}

interface IndexInfo {
  index_name: string;
  column_name: string;
  is_unique: boolean;
  is_primary: boolean;
}

interface ForeignKeyInfo {
  column_name: string;
  foreign_table: string;
  foreign_column: string;
}

/** The documented meaning of a column: the owner's comment and, for enums, the allowed values. */
interface ColumnNote {
  comment?: string;
  enum_values?: string[];
}

interface TableMetadata {
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
  notes: Map<string, ColumnNote>;
  /** Set when an optional lookup failed. The columns are still complete. */
  partialNotice?: string;
}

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

interface MysqlColumnRow extends ColumnInfo {
  column_comment: string | null;
  column_type: string | null;
}

interface PostgresColumnNote {
  column_name: string;
  column_comment: string | null;
  enum_values: string | null;
}

const EMPTY_METADATA = (): TableMetadata => ({
  columns: [],
  indexes: [],
  foreignKeys: [],
  notes: new Map(),
});

async function readSqliteMetadata(executor: DbExecutor, tableName: string): Promise<TableMetadata> {
  const quoted = quoteSqliteIdentifier(tableName);
  const [pragmaColumns, pragmaFk, pragmaIdx] = await Promise.all([
    executor.query<PragmaColumn>(`PRAGMA table_info(${quoted})`),
    executor.query<PragmaForeignKey>(`PRAGMA foreign_key_list(${quoted})`),
    executor.query<PragmaIndex>(`PRAGMA index_list(${quoted})`),
  ]);
  return {
    ...EMPTY_METADATA(),
    columns: pragmaColumns.map((c) => ({
      column_name: c.name,
      data_type: c.type || "TEXT",
      is_nullable: c.notnull ? "NO" : "YES",
      column_default: c.dflt_value ?? null,
      character_maximum_length: null,
    })),
    indexes: pragmaIdx.map((i) => ({
      index_name: i.name,
      column_name: "",
      is_unique: Boolean(i.unique),
      is_primary: i.origin === "pk",
    })),
    foreignKeys: pragmaFk.map((fk) => ({
      column_name: fk.from,
      foreign_table: fk.table,
      foreign_column: fk.to,
    })),
  };
}

/**
 * Redshift has no PG_TABLE_DEF-based column query that works, so columns come from
 * information_schema. Sort and dist keys come from SVV_TABLE_INFO. A failure there is reported
 * as a notice and does not hide the columns.
 */
async function readRedshiftMetadata(
  executor: DbExecutor,
  tableName: string,
): Promise<TableMetadata> {
  // get_database_schema returns "schema.table", so accept that form and filter by schema.
  const { schema, table } = splitQualifiedTableName(tableName);
  const schemaFilter = schema ? " AND table_schema = $2" : "";
  const metaSchemaFilter = schema ? " AND schema = $2" : "";
  const params = schema ? [table, schema] : [table];

  let metaFailed = false;
  const [columns, metaRows] = await Promise.all([
    executor.query<ColumnInfo>(
      `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
       FROM information_schema.columns
       WHERE table_name = $1${schemaFilter}
       ORDER BY ordinal_position`,
      params,
    ),
    executor
      .query<{ sortkey1?: string | null; diststyle?: string | null }>(
        `SELECT sortkey1, diststyle FROM SVV_TABLE_INFO WHERE "table" = $1${metaSchemaFilter}`,
        params,
      )
      .catch(() => {
        metaFailed = true;
        return [];
      }),
  ]);

  // SVV_TABLE_INFO has no distkey column, so the dist key is parsed from diststyle (e.g. KEY(col)).
  const meta = metaRows[0] ?? {};
  const indexes: IndexInfo[] = [];
  if (meta.sortkey1) {
    indexes.push(keyIndex(`sort_key:${meta.sortkey1}`, meta.sortkey1));
  }
  const distKey = parseRedshiftDistKey(meta.diststyle);
  if (distKey) {
    indexes.push(keyIndex(`dist_key:${distKey}`, distKey));
  }

  return {
    ...EMPTY_METADATA(),
    columns,
    indexes,
    partialNotice: metaFailed
      ? "Sort and distribution keys could not be read from SVV_TABLE_INFO, so they are missing from indexes. Columns are complete."
      : undefined,
  };
}

function keyIndex(indexName: string, columnName: string): IndexInfo {
  return { index_name: indexName, column_name: columnName, is_unique: false, is_primary: false };
}

async function readMysqlMetadata(
  executor: DbExecutor,
  database: string,
  tableName: string,
): Promise<TableMetadata> {
  const [columnRows, indexes, foreignKeys] = await Promise.all([
    executor.query<MysqlColumnRow>(
      `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length,
              column_comment, column_type
       FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ?
       ORDER BY ordinal_position`,
      [database, tableName],
    ),
    executor.query<IndexInfo>(
      `SELECT index_name, column_name, (non_unique = 0) as is_unique, (index_name = 'PRIMARY') as is_primary
       FROM information_schema.statistics
       WHERE table_schema = ? AND table_name = ?`,
      [database, tableName],
    ),
    executor.query<ForeignKeyInfo>(
      `SELECT column_name, referenced_table_name as foreign_table, referenced_column_name as foreign_column
       FROM information_schema.key_column_usage
       WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL`,
      [database, tableName],
    ),
  ]);

  const notes = new Map<string, ColumnNote>();
  const columns = columnRows.map(({ column_comment, column_type, ...column }) => {
    const note: ColumnNote = {};
    if (column_comment) note.comment = column_comment;
    const values = parseMysqlEnumValues(column_type);
    if (values) note.enum_values = values;
    if (Object.keys(note).length > 0) notes.set(column.column_name, note);
    return column;
  });
  return { columns, indexes, foreignKeys, notes };
}

/** Infers field names and types from a sample of documents, since MongoDB has no fixed schema. */
async function readMongoMetadata(executor: DbExecutor, tableName: string): Promise<TableMetadata> {
  const sample = await executor.query<Record<string, unknown>>(
    JSON.stringify({ op: "sample", collection: tableName, limit: 50 }),
  );
  const fieldTypes = new Map<string, Set<string>>();
  for (const doc of sample) {
    for (const [key, value] of Object.entries(doc)) {
      const types = fieldTypes.get(key) ?? new Set<string>();
      types.add(bsonTypeName(value));
      fieldTypes.set(key, types);
    }
  }
  const columns = Array.from(fieldTypes.entries()).map(([column_name, types]) => ({
    column_name,
    data_type: Array.from(types).join(" | "),
    is_nullable: types.has("null") ? "YES" : "UNKNOWN",
    column_default: null,
    character_maximum_length: null,
  }));

  const mongoIndexes = await executor.query<MongoIndex>(
    JSON.stringify({ op: "listIndexes", collection: tableName }),
  );
  return {
    ...EMPTY_METADATA(),
    columns,
    indexes: mongoIndexes.map((idx) => ({
      index_name: idx.index_name,
      column_name: idx.column_name,
      is_unique: Boolean(idx.is_unique),
      is_primary: Boolean(idx.is_primary),
    })),
    // MongoDB has no foreign key constraints.
  };
}

function bsonTypeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return typeof value;
}

/** PostgreSQL and other information_schema engines (public schema). */
async function readPostgresMetadata(
  executor: DbExecutor,
  tableName: string,
): Promise<TableMetadata> {
  const [columns, indexes, foreignKeys, noteRows] = await Promise.all([
    executor.query<ColumnInfo>(
      `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position`,
      [tableName],
    ),
    executor.query<IndexInfo>(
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
    executor.query<ForeignKeyInfo>(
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
    executor.query<PostgresColumnNote>(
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

  const notes = new Map<string, ColumnNote>();
  for (const row of noteRows) {
    const note: ColumnNote = {};
    if (row.column_comment) note.comment = row.column_comment;
    if (row.enum_values) note.enum_values = row.enum_values.split("\u001f");
    if (Object.keys(note).length > 0) notes.set(row.column_name, note);
  }
  return { columns, indexes, foreignKeys, notes };
}

async function readMetadata(
  engine: DbEngineType,
  executor: DbExecutor,
  database: string,
  tableName: string,
): Promise<TableMetadata> {
  switch (engine) {
    case "sqlite":
      return readSqliteMetadata(executor, tableName);
    case "redshift":
      return readRedshiftMetadata(executor, tableName);
    case "mysql":
      return readMysqlMetadata(executor, database, tableName);
    case "mongodb":
      return readMongoMetadata(executor, tableName);
    case "postgresql":
      return readPostgresMetadata(executor, tableName);
  }
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

function errorJson(error: string, hint: string): string {
  return JSON.stringify({ error, hint });
}

/**
 * Adds the policy's decision to each column. Column names and defaults are metadata, but defaults
 * can be literal values and MongoDB field names come from sampled documents, so both are scanned.
 */
function protectColumns(
  policy: PrivacyPolicy,
  engine: DbEngineType,
  tableName: string,
  metadata: TableMetadata,
) {
  return metadata.columns.map((column) => {
    const note = metadata.notes.get(column.column_name);
    const decision = decideColumn(policy, [tableName], column.column_name);
    return {
      ...column,
      column_name: engine === "mongodb" ? scanText(policy, column.column_name) : column.column_name,
      column_default:
        typeof column.column_default === "string"
          ? scanText(policy, column.column_default)
          : column.column_default,
      ...(note?.comment ? { comment: scanText(policy, note.comment) } : {}),
      ...(note?.enum_values
        ? { enum_values: note.enum_values.map((value) => scanText(policy, value)) }
        : {}),
      ...(decision.action === "allow" ? {} : { privacy: decision.action }),
    };
  });
}

function schemaHint(
  engine: DbEngineType,
  columnCount: number,
  protectedColumns: ReturnType<typeof protectColumns>,
): string {
  if (engine === "mongodb" && columnCount === 0) {
    return "This collection is empty (or the field sample was too small to infer any columns). Confirm the collection name via get_database_schema.";
  }
  const hasNotes = protectedColumns.some((c) => "comment" in c || "enum_values" in c);
  const hasProtected = protectedColumns.some((c) => "privacy" in c);
  return [
    "Use execute_read_query to query this table.",
    hasNotes
      ? " Columns with 'comment' or 'enum_values' document what their values mean; check them before interpreting status or type codes."
      : " No column comments are stored, so confirm what codes mean with the user before interpreting them.",
    hasProtected
      ? " Columns with privacy 'block' can be selected directly in the outer SELECT list and return masked values, but cannot be filtered, joined, grouped, sorted or computed on; 'mask' and 'hash' columns return protected values."
      : "",
  ].join("");
}

export async function getTableSchema(databaseId: string, tableName: string): Promise<string> {
  const [conn] = await db
    .select()
    .from(databaseConnections)
    .where(eq(databaseConnections.id, databaseId));

  if (!conn) {
    return errorJson(
      `Database "${databaseId}" not found.`,
      "Call list_databases to get valid database_id values.",
    );
  }
  if (conn.status !== "enabled") {
    return errorJson(
      `Database "${conn.name}" is disabled.`,
      "Ask the user to enable the database in DB MCP (Connections) before querying.",
    );
  }

  const engine = conn.type as DbEngineType;
  const policy = await getGlobalPolicy();
  if (policy.hiddenTables.some((hidden) => tableMatches(hidden, tableName))) {
    // A hidden table looks the same as a missing one. A MongoDB collection gets an empty result
    // instead, which is how an empty collection is reported.
    if (engine === "mongodb") {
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
    return errorJson(
      `Table "${tableName}" not found in database "${conn.name}".`,
      "Call get_database_schema to list available table names.",
    );
  }

  let metadata: TableMetadata;
  try {
    const executor = await getExecutor(conn.id, conn as DbConfig);
    metadata = await readMetadata(engine, executor, conn.databaseName, tableName);
  } catch (err: unknown) {
    const cleanMsg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err), policy);
    return JSON.stringify({
      error: cleanMsg,
      database: conn.name,
      table: tableName,
      columns: [],
      indexes: [],
      foreignKeys: [],
      hint: schemaFallbackHint(engine, tableName),
    });
  }

  if (metadata.columns.length === 0 && engine !== "mongodb") {
    return errorJson(
      `Table "${tableName}" not found in database "${conn.name}".`,
      "Call get_database_schema to list available table names.",
    );
  }

  const protectedColumns = protectColumns(policy, engine, tableName, metadata);
  return JSON.stringify({
    database: conn.name,
    type: conn.type,
    privacy_mode: policy.mode,
    table: tableName,
    columns: protectedColumns,
    indexes: metadata.indexes,
    foreignKeys: metadata.foreignKeys,
    ...(metadata.partialNotice ? { notes: metadata.partialNotice } : {}),
    hint: schemaHint(engine, metadata.columns.length, protectedColumns),
  });
}
