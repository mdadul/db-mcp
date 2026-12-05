import { eq } from "drizzle-orm";

import { db } from "../../db/client.ts";
import { databaseConnections } from "../../db/schema.ts";
import { sanitizeErrorMessage } from "../../privacy/engine.ts";
import { tableMatches } from "../../privacy/rules.ts";
import { getGlobalPolicy } from "../../privacy/store.ts";
import { getExecutor } from "../../services/connPool.ts";
import type { DbConfig } from "../../services/dbExecutor.ts";
import { searchTables } from "./tableSearch.ts";

export async function getDatabaseSchema(databaseId: string, filter?: string): Promise<string> {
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

  const executor = await getExecutor(conn.id, conn as DbConfig);

  interface TableRow {
    table_name?: string | null;
    TABLE_NAME?: string | null;
    table_type?: string | null;
    TABLE_TYPE?: string | null;
  }

  let tables: TableRow[] = [];

  try {
    switch (conn.type) {
      case "sqlite":
        tables = await executor.query<TableRow>(
          `SELECT name AS table_name, type AS table_type FROM sqlite_master WHERE type='table' ORDER BY name`,
        );
        break;
      case "redshift":
        tables = await executor.query<TableRow>(
          `SELECT schema || '.' || "table" AS table_name, 'BASE TABLE' AS table_type
           FROM SVV_TABLE_INFO
           ORDER BY schema, "table"`,
        );
        break;
      case "mysql":
        tables = await executor.query<TableRow>(
          `SELECT table_name, table_type 
           FROM information_schema.tables 
           WHERE table_schema = ? 
           ORDER BY table_name`,
          [conn.databaseName],
        );
        break;
      case "mongodb":
        tables = await executor.query<TableRow>(JSON.stringify({ op: "listCollections" }));
        break;
      case "postgresql":
      default:
        tables = await executor.query<TableRow>(
          `SELECT table_name, table_type
           FROM information_schema.tables
           WHERE table_schema = 'public'
           ORDER BY table_name`,
        );
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = sanitizeErrorMessage(rawMsg, policy);
    return JSON.stringify({ error: cleanMsg, database: conn.name, type: conn.type, tables: [] });
  }

  const normalizedTables = tables
    .map((t) => {
      const tableName = t?.table_name ?? t?.TABLE_NAME ?? null;
      const tableType = t?.table_type ?? t?.TABLE_TYPE ?? null;
      return {
        table_name: tableName,
        table_type: tableType,
      };
    })
    .filter((t) => typeof t.table_name === "string" && t.table_name.length > 0) as {
    table_name: string;
    table_type: string | null;
  }[];

  const visibleTables = normalizedTables.filter(
    (table) => !policy.hiddenTables.some((hidden) => tableMatches(hidden, table.table_name)),
  );

  // Hidden tables are removed before ranking, so they can never appear as a suggestion either.
  const { matches, suggestions } = searchTables(visibleTables, filter);

  if (matches.length === 0) {
    const closest = suggestions.map((t) => t.table_name);
    return JSON.stringify({
      database: conn.name,
      type: conn.type,
      table_count: 0,
      tables: [],
      ...(closest.length > 0 ? { closest_matches: closest } : {}),
      hint: noMatchHint(conn.name, filter, closest),
    });
  }

  const approximate = matches.some((t) => t.match_score < 1);
  return JSON.stringify({
    database: conn.name,
    type: conn.type,
    table_count: matches.length,
    tables: matches,
    table_names: matches.map((t) => t.table_name),
    hint: approximate
      ? "Some tables matched approximately (see match_score). Confirm the name before calling get_table_schema. Use get_table_schema to inspect columns, indexes, and foreign keys."
      : "Use get_table_schema to inspect columns, indexes, and foreign keys for a specific table.",
  });
}

function noMatchHint(databaseName: string, filter: string | undefined, closest: string[]): string {
  if (!filter) return `No tables found in database "${databaseName}".`;
  if (closest.length > 0) {
    return `No table matches "${filter}". Closest names: ${closest.join(", ")}. Check the spelling, or call get_database_schema without a filter to list all tables.`;
  }
  return `No tables matching "${filter}". Try a broader filter or omit it to list all tables.`;
}
