import { sanitizeErrorMessage } from "../../privacy/engine.ts";
import { isHiddenTable } from "../../privacy/rules.ts";
import { getGlobalPolicy } from "../../privacy/store.ts";
import { findEnabledConnection } from "../../services/connections.ts";
import { getExecutor } from "../../services/connPool.ts";
import { searchTables } from "./tableSearch.ts";

interface TableEntry {
  table_name: string;
  table_type: string | null;
}

function hasTableName(entry: {
  table_name: string | null;
  table_type: string | null;
}): entry is TableEntry {
  return typeof entry.table_name === "string" && entry.table_name.length > 0;
}

export async function getDatabaseSchema(databaseId: string, filter?: string): Promise<string> {
  const lookup = await findEnabledConnection(databaseId);
  if (!lookup.ok) return JSON.stringify({ error: lookup.error, hint: lookup.hint });
  const conn = lookup.connection;

  const policy = await getGlobalPolicy();

  const executor = await getExecutor(conn.id, conn);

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
    .map((t) => ({
      table_name: t?.table_name ?? t?.TABLE_NAME ?? null,
      table_type: t?.table_type ?? t?.TABLE_TYPE ?? null,
    }))
    .filter(hasTableName);

  const visibleTables = normalizedTables.filter(
    (table) => !isHiddenTable(policy.hiddenTables, table.table_name),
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
