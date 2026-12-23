import type { DbEngineType } from "@server/domain/dbEngine.ts";

import { splitQualifiedTableName } from "./redshiftMeta.ts";

// Helpers for the documented meaning of columns (comments and enum values).

/** Quotes an identifier for SQLite, doubling any embedded double quote. */
export function quoteSqliteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** MySQL enum columns list their values in COLUMN_TYPE, for example enum('open','closed'). */
export function parseMysqlEnumValues(columnType: string | null | undefined): string[] | undefined {
  if (!columnType) return undefined;
  const match = /^enum\((.*)\)$/i.exec(columnType.trim());
  if (!match) return undefined;
  const body = match[1] ?? "";
  return Array.from(body.matchAll(/'((?:[^']|'')*)'/g), (m) => (m[1] ?? "").replace(/''/g, "'"));
}

/**
 * Fallback for when get_table_schema itself fails: a query the agent can run with
 * execute_read_query to read the same column list. Never point at get_table_schema alone.
 */
export function schemaFallbackHint(engine: DbEngineType, tableName: string): string {
  // Only Redshift names a table as schema.table. The other engines' metadata readers use the whole
  // name, so the hint must use it too.
  const { schema, table } =
    engine === "redshift" ? splitQualifiedTableName(tableName) : { schema: null, table: tableName };
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const prefix =
    "get_table_schema failed for this table. Read its columns with execute_read_query instead: ";
  switch (engine) {
    case "sqlite":
      return `${prefix}SELECT * FROM ${quoteSqliteIdentifier(table)} LIMIT 0 (the result columns are the table's columns).`;
    case "mysql":
      return `${prefix}SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ${quote(table)} ORDER BY ordinal_position`;
    case "mongodb":
      return "get_table_schema failed for this collection. Confirm the collection name with get_database_schema, then retry.";
    default: {
      const schemaClause = schema ? ` AND table_schema = ${quote(schema)}` : "";
      return `${prefix}SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = ${quote(table)}${schemaClause} ORDER BY ordinal_position`;
    }
  }
}
