import { db } from "@server/db/client.ts";
import { queryLogs, type DatabaseConnectionRow } from "@server/db/schema.ts";
import { BadRequestError } from "@server/errors.ts";
import { runProtectedQuery, type ProtectedQueryOptions } from "@server/privacy/protectedQuery.ts";
import { quoteIdentifier } from "@server/query/identifiers.ts";
import {
  assertReadOnly,
  capRowCount,
  injectLimit,
  DEFAULT_ROW_LIMIT,
  QUERY_TIMEOUT_MS,
  ROW_RETURNING_STATEMENT,
} from "@server/query/safety.ts";
import { sanitizeQuery, sanitizeToolArgs } from "@server/services/activitySanitizer.ts";
import { getExecutor } from "@server/services/connPool.ts";
import { type DbConfig } from "@server/services/dbExecutor.ts";
import { withQueryTimeout } from "@server/services/queryTimeout.ts";
import { desc, eq } from "drizzle-orm";

import { getTableSchemaApi } from "./schemaIntrospection.ts";
import { findOrThrow, getEnabledExecutor, normalizeRows, sanitizeError } from "./shared.ts";
import type {
  StructuredQueryResult,
  QueryLogItem,
  DbEngineType,
  BrowseRowsInput,
  BrowseRowsResult,
} from "./types.ts";

export async function browseTableRows(
  id: string,
  tableName: string,
  input: BrowseRowsInput,
): Promise<BrowseRowsResult> {
  const { row, executor } = await getEnabledExecutor(id);
  const structure = await getTableSchemaApi(id, tableName, input.schema);
  if (input.orderBy && !structure.columns.some((column) => column.name === input.orderBy))
    throw new BadRequestError(
      `Unknown order column "${input.orderBy}"`,
      "Choose an orderBy column returned by the table schema endpoint.",
    );
  const startedAt = Date.now();
  let rows: Record<string, unknown>[] = [];
  let auditQuery = "";
  try {
    if (row.type === "mongodb") {
      auditQuery = JSON.stringify({
        op: "browse",
        collection: tableName,
        orderBy: input.orderBy,
        direction: input.direction,
        limit: input.limit + 1,
        offset: input.offset,
      });
      rows = await withQueryTimeout(
        executor.query<Record<string, unknown>>(auditQuery),
        QUERY_TIMEOUT_MS,
      );
    } else {
      const table =
        row.type === "sqlite"
          ? quoteIdentifier(tableName, "sqlite")
          : `${quoteIdentifier(structure.schema, row.type as DbEngineType)}.${quoteIdentifier(tableName, row.type as DbEngineType)}`;
      const order = input.orderBy
        ? ` ORDER BY ${quoteIdentifier(input.orderBy, row.type as DbEngineType)} ${input.direction.toUpperCase()}`
        : "";
      auditQuery = `SELECT * FROM ${table}${order} LIMIT ${input.limit + 1} OFFSET ${input.offset}`;
      rows = await withQueryTimeout(
        executor.query<Record<string, unknown>>(auditQuery),
        QUERY_TIMEOUT_MS,
      );
    }
  } catch (error) {
    const executionTimeMs = Date.now() - startedAt;
    await recordQueryLog({
      databaseConnectionId: row.id,
      query: auditQuery,
      executionTimeMs,
      rowCount: null,
      status: "error",
      error: sanitizeError(error),
      source: "app",
    });
    throw new BadRequestError(
      "Unable to browse table rows",
      "Check the selected table, schema, and database permissions.",
    );
  }
  const executionTimeMs = Date.now() - startedAt;
  const hasMore = rows.length > input.limit;
  const visibleRows = normalizeRows(rows.slice(0, input.limit));
  const columns = structure.columns.map(({ name, dataType }) => ({ name, dataType }));
  await recordQueryLog({
    databaseConnectionId: row.id,
    query: auditQuery,
    executionTimeMs,
    rowCount: visibleRows.length,
    status: "success",
    source: "app",
  });
  return {
    columns,
    rows: visibleRows,
    limit: input.limit,
    offset: input.offset,
    hasMore,
    executionTimeMs,
  };
}

// ---------------------------------------------------------------------------
// Interactive Structured Query Execution
// ---------------------------------------------------------------------------

/**
 * Writes an activity-log row. A failed log write is reported but does not fail the query it
 * describes, so the user never loses a result because the log was unavailable.
 */
async function recordQueryLog(values: typeof queryLogs.$inferInsert): Promise<void> {
  try {
    await db.insert(queryLogs).values(values);
  } catch (err) {
    console.error(
      "[DB] could not write the query log",
      err instanceof Error ? err.name : "unknown",
    );
  }
}

/**
 * Records a query that was refused before it ran, and returns the result the editor shows.
 * The text is logged with its literals redacted, like every other query.
 */
async function rejectQuery(
  row: DatabaseConnectionRow,
  query: string,
  source: "mcp" | "app",
  message: string,
  hint: string,
): Promise<StructuredQueryResult> {
  await recordQueryLog({
    databaseConnectionId: row.id,
    query:
      row.type === "mongodb"
        ? (sanitizeToolArgs(query) ?? "")
        : sanitizeQuery(query, row.type as DbEngineType),
    executionTimeMs: 0,
    rowCount: null,
    status: "blocked",
    error: message,
    source,
  });
  return {
    success: false,
    executionTimeMs: 0,
    rowCount: 0,
    columns: [],
    rows: [],
    error: message,
    truncated: false,
    hint,
  };
}

/**
 * Caps the rows a query can return to `cap`. SQL uses the same top-level LIMIT rewrite as the MCP
 * path, so a LIMIT inside a subquery keeps its meaning. A statement that does not return rows is
 * left as it is.
 */
function withRowCap(query: string, cap: number, engine: DbEngineType): string {
  if (engine === "mongodb") return injectLimit(query, cap, engine);
  return ROW_RETURNING_STATEMENT.test(query) ? capRowCount(query, cap, engine) : query;
}

export async function executeQueryStructured(
  id: string,
  query: string,
  limit?: number,
  source: "mcp" | "app" = "app",
): Promise<StructuredQueryResult> {
  const row = await findOrThrow(id);
  if (row.status !== "enabled") {
    throw new BadRequestError(
      `Database "${row.name}" is disabled`,
      "Enable the connection before querying it.",
    );
  }

  try {
    assertReadOnly(query, row.type as DbEngineType);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Only read-only queries are allowed";
    const hint =
      row.type === "mongodb"
        ? 'Use the read-only MongoDB JSON query shape: {"collection":"name","filter":{}}.'
        : "Only SELECT, EXPLAIN, SHOW, and DESCRIBE statements are allowed. Write operations are blocked.";
    return rejectQuery(row, query, source, message, hint);
  }

  const effectiveLimit = limit ?? DEFAULT_ROW_LIMIT;
  const requestedLimit = effectiveLimit + 1;
  let finalQuery: string;
  try {
    finalQuery = withRowCap(query, requestedLimit, row.type as DbEngineType);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The row limit could not be applied";
    return rejectQuery(
      row,
      query,
      source,
      message,
      "Use one top-level LIMIT <number>, optionally with OFFSET. FETCH FIRST and multiple LIMIT clauses are not supported.",
    );
  }
  const executor = await getExecutor(row.id, row as DbConfig);

  const start = Date.now();
  let status: "success" | "error" = "success";
  let error: string | null = null;
  let rows: Record<string, unknown>[] = [];
  let columns: { name: string }[] = [];
  let truncated = false;
  let hint: string | null = null;

  try {
    const rawRows = await withQueryTimeout(
      executor.query<Record<string, unknown>>(finalQuery),
      QUERY_TIMEOUT_MS,
    );

    const fetchedRows = Array.isArray(rawRows) ? normalizeRows(rawRows) : [];
    truncated = fetchedRows.length > effectiveLimit;
    rows = fetchedRows.slice(0, effectiveLimit);
    const [firstRow] = rows;
    if (firstRow) {
      columns = Object.keys(firstRow).map((name) => ({ name }));
    }
  } catch (err) {
    status = "error";
    error = err instanceof Error ? err.message : String(err);
    hint = error.toLowerCase().includes("timeout")
      ? "The query exceeded the execution time limit. Narrow the query with filters or a smaller result set."
      : /syntax|parse error|near .*error/i.test(error)
        ? "Check the SQL syntax for this database engine and try the query again."
        : "Check the referenced table and column names. Use the schema endpoints to inspect the database.";
  }

  const executionTimeMs = Date.now() - start;

  // Audit log
  await db
    .insert(queryLogs)
    .values({
      databaseConnectionId: row.id,
      // Same redaction as tool-call args: literals can contain secrets.
      // MongoDB queries are JSON, so keep their structure and redact sensitive keys.
      query:
        row.type === "mongodb"
          ? (sanitizeToolArgs(finalQuery) ?? "")
          : sanitizeQuery(finalQuery, row.type as DbEngineType),
      executionTimeMs,
      rowCount: status === "success" ? rows.length : null,
      status,
      error,
      source,
    })
    .catch((err) =>
      console.error(
        "Failed to persist query audit log",
        err instanceof Error ? err.message : "unknown error",
      ),
    );

  return {
    success: status === "success",
    executionTimeMs,
    rowCount: rows.length,
    columns,
    rows,
    error,
    truncated,
    hint:
      hint ??
      (truncated
        ? `Results capped at ${effectiveLimit} rows. Add a WHERE clause or explicit LIMIT to narrow the results.`
        : null),
  };
}

// ---------------------------------------------------------------------------
// Audit Query Logs
// ---------------------------------------------------------------------------

export async function getDatabaseLogs(id: string, limit = 50): Promise<QueryLogItem[]> {
  await findOrThrow(id);
  const rows = await db
    .select()
    .from(queryLogs)
    .where(eq(queryLogs.databaseConnectionId, id))
    .orderBy(desc(queryLogs.createdAt))
    .limit(limit);

  return rows.map((r) => ({
    id: r.id,
    databaseConnectionId: r.databaseConnectionId,
    query: r.query,
    executionTimeMs: r.executionTimeMs,
    rowCount: r.rowCount,
    status: r.status,
    error: r.error,
    source: r.source as "mcp" | "app",
    createdAt: r.createdAt.toISOString(),
  }));
}

// ---------------------------------------------------------------------------
// MCP-facing query execution lives in src/privacy/protectedQuery.ts: every result an AI
// client receives goes through the privacy engine there.
// ---------------------------------------------------------------------------

/**
 * Runs a query through the same path as the MCP tool and returns what an AI client would receive,
 * optionally under an unsaved policy.
 */
export function previewProtectedQuery(
  databaseId: string,
  query: string,
  limit: number | undefined,
  policy: ProtectedQueryOptions["policy"],
) {
  return runProtectedQuery(databaseId, query, limit, { source: "app", policy });
}
