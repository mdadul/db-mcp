import type { DbEngineType } from "@server/domain/dbEngine.ts";
import { sanitizeErrorMessage, scanText } from "@server/privacy/engine.ts";
import type { PrivacyPolicy } from "@server/privacy/policy.ts";
import { decideColumn, isHiddenTable } from "@server/privacy/rules.ts";
import { getGlobalPolicy } from "@server/privacy/store.ts";
import { findEnabledConnection } from "@server/services/connections.ts";
import { getExecutor } from "@server/services/connPool.ts";

import { schemaFallbackHint } from "./schemaNotes.ts";
import { readMetadata, type TableMetadata } from "./tableMetadata.ts";
import { toolFailure, toolSuccess, type ToolOutcome } from "./toolOutcome.ts";

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

const EMPTY_COLLECTION_HINT =
  "This collection is empty (or the field sample was too small to infer any columns). Confirm the collection name via get_database_schema.";

const LIST_TABLES_HINT = "Call get_database_schema to list available table names.";

function errorOutcome(error: string, hint: string): ToolOutcome {
  return toolFailure(JSON.stringify({ error, hint }));
}

function tableNotFoundOutcome(databaseName: string, tableName: string): ToolOutcome {
  return errorOutcome(
    `Table "${tableName}" not found in database "${databaseName}".`,
    LIST_TABLES_HINT,
  );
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
    return EMPTY_COLLECTION_HINT;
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

export async function getTableSchema(databaseId: string, tableName: string): Promise<ToolOutcome> {
  const lookup = await findEnabledConnection(databaseId);
  if (!lookup.ok) return errorOutcome(lookup.error, lookup.hint);
  const conn = lookup.connection;
  const engine = conn.type;

  const policy = await getGlobalPolicy();
  if (isHiddenTable(policy.hiddenTables, tableName)) {
    // A hidden table looks the same as a missing one. A MongoDB collection gets an empty result
    // instead, which is how an empty collection is reported.
    if (engine === "mongodb") {
      return toolSuccess(
        JSON.stringify({
          database: conn.name,
          type: conn.type,
          privacy_mode: policy.mode,
          table: tableName,
          columns: [],
          indexes: [],
          foreignKeys: [],
          hint: EMPTY_COLLECTION_HINT,
        }),
      );
    }
    return tableNotFoundOutcome(conn.name, tableName);
  }

  let metadata: TableMetadata;
  try {
    const executor = await getExecutor(conn.id, conn);
    metadata = await readMetadata(engine, executor, conn.databaseName, tableName);
  } catch (err: unknown) {
    const cleanMsg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err), policy);
    return toolFailure(
      JSON.stringify({
        error: cleanMsg,
        database: conn.name,
        table: tableName,
        columns: [],
        indexes: [],
        foreignKeys: [],
        hint: schemaFallbackHint(engine, tableName),
      }),
    );
  }

  if (metadata.columns.length === 0 && engine !== "mongodb") {
    return tableNotFoundOutcome(conn.name, tableName);
  }

  const protectedColumns = protectColumns(policy, engine, tableName, metadata);
  return toolSuccess(
    JSON.stringify({
      database: conn.name,
      type: conn.type,
      privacy_mode: policy.mode,
      table: tableName,
      columns: protectedColumns,
      indexes: metadata.indexes,
      foreignKeys: metadata.foreignKeys,
      ...(metadata.partialNotice ? { notes: metadata.partialNotice } : {}),
      hint: schemaHint(engine, metadata.columns.length, protectedColumns),
    }),
  );
}
