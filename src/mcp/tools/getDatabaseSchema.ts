import { sanitizeErrorMessage } from "@server/privacy/engine.ts";
import { isHiddenTable } from "@server/privacy/rules.ts";
import { getGlobalPolicy } from "@server/privacy/store.ts";
import { findEnabledConnection, type EnabledConnection } from "@server/services/connections.ts";
import { getExecutor } from "@server/services/connPool.ts";
import type { DbExecutor } from "@server/services/dbExecutor.ts";

import { normalizeTableRows, type TableRow } from "./tableRows.ts";
import { searchTables } from "./tableSearch.ts";
import { toolFailure, toolSuccess, type ToolOutcome } from "./toolOutcome.ts";

async function listTableRows(conn: EnabledConnection, executor: DbExecutor): Promise<TableRow[]> {
  let tables: TableRow[] = [];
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
  return tables;
}

export async function getDatabaseSchema(databaseId: string, filter?: string): Promise<ToolOutcome> {
  const lookup = await findEnabledConnection(databaseId);
  if (!lookup.ok) return toolFailure(JSON.stringify({ error: lookup.error, hint: lookup.hint }));
  const conn = lookup.connection;

  const policy = await getGlobalPolicy();

  const executor = await getExecutor(conn.id, conn);

  let tables: TableRow[] = [];

  try {
    tables = await listTableRows(conn, executor);
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = sanitizeErrorMessage(rawMsg, policy);
    return toolFailure(
      JSON.stringify({ error: cleanMsg, database: conn.name, type: conn.type, tables: [] }),
    );
  }

  const normalizedTables = normalizeTableRows(tables);

  const visibleTables = normalizedTables.filter(
    (table) => !isHiddenTable(policy.hiddenTables, table.table_name),
  );

  // Hidden tables are removed before ranking, so they can never appear as a suggestion either.
  const { matches, suggestions } = searchTables(visibleTables, filter);

  if (matches.length === 0) {
    const closest = suggestions.map((t) => t.table_name);
    return toolSuccess(
      JSON.stringify({
        database: conn.name,
        type: conn.type,
        table_count: 0,
        tables: [],
        ...(closest.length > 0 ? { closest_matches: closest } : {}),
        hint: noMatchHint(conn.name, filter, closest),
      }),
    );
  }

  const approximate = matches.some((t) => t.match_score < 1);
  return toolSuccess(
    JSON.stringify({
      database: conn.name,
      type: conn.type,
      table_count: matches.length,
      tables: matches,
      table_names: matches.map((t) => t.table_name),
      hint: approximate
        ? "Some tables matched approximately (see match_score). Confirm the name before calling get_table_schema. Use get_table_schema to inspect columns, indexes, and foreign keys."
        : "Use get_table_schema to inspect columns, indexes, and foreign keys for a specific table.",
    }),
  );
}

function noMatchHint(databaseName: string, filter: string | undefined, closest: string[]): string {
  if (!filter) return `No tables found in database "${databaseName}".`;
  if (closest.length > 0) {
    return `No table matches "${filter}". Closest names: ${closest.join(", ")}. Check the spelling, or call get_database_schema without a filter to list all tables.`;
  }
  return `No tables matching "${filter}". Try a broader filter or omit it to list all tables.`;
}
