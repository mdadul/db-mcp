import { eq } from "drizzle-orm";

import type { DbEngineType } from "../api/routes/databases/types.ts";
import { db } from "../db/client.ts";
import { sanitizeQuery, sanitizeToolArgs } from "../db/logToolCall.ts";
import { databaseConnections, queryLogs } from "../db/schema.ts";
import { currentMcpClient } from "../mcp/clientIdentity.ts";
import { toJsonSafe } from "../query/jsonSafe.ts";
import { assertReadOnly, capRowCount, injectLimit, MAX_ROWS } from "../query/safety.ts";
import { getExecutor } from "../services/connPool.ts";
import type { DbConfig, DetailedResult } from "../services/dbExecutor.ts";
import {
  auditSummary,
  capResponseSize,
  sanitizeErrorMessage,
  sanitizeResult,
  type PrivacyAuditSummary,
  type PrivacyReport,
} from "./engine.ts";
import type { PrivacyMode, PrivacyPolicy } from "./policy.ts";
import { analyzeQuery } from "./sqlAnalysis.ts";
import { getGlobalPolicy } from "./store.ts";

// ---------------------------------------------------------------------------
// The single path by which query results reach an AI client. The MCP tool returns
// `payload` as is, and the app's data preview shows the same payload, so the preview is
// exactly what the AI would receive rather than an approximation.
// ---------------------------------------------------------------------------

export interface PrivacyPayloadSummary {
  mode: PrivacyMode;
  masked_columns: string[];
  hashed_columns: string[];
  blocked_columns: string[];
  masked_values: number;
  value_detections: PrivacyAuditSummary["value_detections"];
}

export interface QuerySuccessPayload {
  row_count: number;
  truncated: boolean;
  columns: string[];
  rows: Record<string, unknown>[];
  privacy: PrivacyPayloadSummary;
  hint: string;
}

export interface QueryErrorPayload {
  error: string;
  hint: string;
  privacy?: { mode: PrivacyMode };
}

export type QueryPayload = QuerySuccessPayload | QueryErrorPayload;

export interface ProtectedQueryResult {
  payload: QueryPayload;
  isError: boolean;
  report: PrivacyReport | null;
  executionTimeMs: number;
}

export interface ProtectedQueryOptions {
  /** 'mcp' for AI clients; 'app' for the desktop preview, which is not counted as AI use. */
  source: "mcp" | "app";
  /** Unsaved policy to preview. Defaults to the global policy. */
  policy?: PrivacyPolicy;
}

function errorResult(error: string, hint: string, mode?: PrivacyMode): ProtectedQueryResult {
  return {
    payload: mode ? { error, hint, privacy: { mode } } : { error, hint },
    isError: true,
    report: null,
    executionTimeMs: 0,
  };
}

/**
 * Makes the database itself stop at `cap` rows. MongoDB uses its DSL limit. SQL SELECT and
 * WITH queries get a single top-level LIMIT. Other statements (SHOW, DESCRIBE, EXPLAIN) return
 * metadata and are left alone.
 */
function applyRowCap(query: string, cap: number, engine: DbEngineType): string {
  if (engine === "mongodb") {
    // Cap a caller-supplied limit before fetching, not after.
    const dsl = JSON.parse(injectLimit(query, cap, engine)) as { limit?: unknown };
    if (typeof dsl.limit !== "number" || dsl.limit > cap || dsl.limit < 1) {
      dsl.limit = cap;
    }
    return JSON.stringify(dsl);
  }
  if (!/^\s*(SELECT|WITH)\b/i.test(query)) return query;
  return capRowCount(query, cap, engine);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Query timed out after ${timeoutMs / 1000}s`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Client-side race, PostgreSQL statement_timeout, MySQL MAX_EXECUTION_TIME, MongoDB maxTimeMS. */
const TIMEOUT_ERROR =
  /timed out|time ?out|statement timeout|max_execution_time|maximum statement execution time|exceeded time limit|MaxTimeMSExpired/i;

function errorHint(message: string, engine: DbEngineType): string {
  if (TIMEOUT_ERROR.test(message))
    return "The query exceeded this connection's execution time limit. Narrow it with filters or a smaller result set.";
  if (engine === "mongodb")
    return "Check your collection name and filter syntax. Use get_table_schema to see inferred fields and indexes.";
  return "Check your SQL syntax and column/table names. Use get_table_schema to verify the schema.";
}

function successHint(
  rowCount: number,
  truncatedBy: "rows" | "response_size" | null,
  effectiveLimit: number,
  policy: PrivacyPolicy,
  privacy: PrivacyPayloadSummary,
): string {
  const parts: string[] = [];
  if (truncatedBy === "rows") {
    parts.push(
      `Results capped at ${effectiveLimit} rows (the global policy allows up to ${policy.limits.maxRows} per query). Add a WHERE clause or aggregate to narrow the results.`,
    );
  } else if (truncatedBy === "response_size") {
    parts.push(
      `Results cut to ${rowCount} row(s) to stay under the global ${Math.round(policy.limits.maxResponseBytes / 1024)} KB response limit. Select fewer columns or add filters.`,
    );
  } else {
    parts.push(
      `Query returned ${rowCount} row(s). Use get_table_schema to explore table structure.`,
    );
  }
  const protectedColumns = [
    ...privacy.masked_columns.map((name) => `${name} (masked)`),
    ...privacy.hashed_columns.map((name) => `${name} (hashed)`),
    ...privacy.blocked_columns.map((name) => `${name} (blocked, masked)`),
  ];
  const detections = Object.values(privacy.value_detections).reduce(
    (sum, count) => sum + (count ?? 0),
    0,
  );
  if (protectedColumns.length > 0 || detections > 0) {
    const details = [
      protectedColumns.length > 0 ? `columns: ${protectedColumns.join(", ")}` : null,
      detections > 0 ? `${detections} sensitive value(s) redacted inside other columns` : null,
    ]
      .filter(Boolean)
      .join("; ");
    parts.push(
      `The global ${privacy.mode} privacy policy protected some data (${details}).${
        privacy.hashed_columns.length > 0
          ? " Hashed values are consistent across queries, so they still work for grouping and comparisons."
          : ""
      } Do not try to recover protected values; if the originals are needed, ask the user to change the policy in DB MCP Settings.`,
    );
  }
  return parts.join(" ");
}

export async function runProtectedQuery(
  id: string,
  query: string,
  limit: number | undefined,
  options: ProtectedQueryOptions,
): Promise<ProtectedQueryResult> {
  const [row] = await db.select().from(databaseConnections).where(eq(databaseConnections.id, id));
  if (!row) {
    return errorResult(
      `Database "${id}" not found.`,
      "Call list_databases to get valid database_id values.",
    );
  }
  if (row.status !== "enabled") {
    return errorResult(
      `Database "${row.name}" is disabled.`,
      "Ask the user to enable the database in DB MCP (Connections) before querying.",
    );
  }
  const engine = row.type as DbEngineType;
  const policy = options.policy ?? (await getGlobalPolicy());
  // Only AI client queries are attributed; the app's preview runs outside an MCP request.
  const client = options.source === "mcp" ? currentMcpClient() : null;
  const clientColumns = {
    clientName: client?.name ?? null,
    clientVersion: client?.version ?? null,
  };
  const loggedQuery = (text: string) =>
    engine === "mongodb" ? (sanitizeToolArgs(text) ?? "") : sanitizeQuery(text);

  const logRejected = async (message: string, privacyRejected: boolean) => {
    await db
      .insert(queryLogs)
      .values({
        databaseConnectionId: row.id,
        query: loggedQuery(query),
        executionTimeMs: 0,
        rowCount: null,
        status: "blocked",
        error: message,
        source: options.source,
        ...clientColumns,
        privacyMode: policy.mode,
        privacySummary: privacyRejected ? JSON.stringify(auditSummary(null, null, true)) : null,
      })
      .catch(() => {});
  };

  try {
    assertReadOnly(query, engine);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logRejected(message, false);
    return errorResult(
      message,
      engine === "mongodb"
        ? 'MongoDB queries must be a JSON DSL: {"collection":"orders","filter":{},"projection":{},"sort":{},"limit":20}. Write/code-executing operators are blocked.'
        : "Only SELECT, EXPLAIN, SHOW, and DESCRIBE statements are allowed. Write operations (INSERT, UPDATE, DELETE, DROP, etc.) are blocked.",
      policy.mode,
    );
  }

  const analysis = analyzeQuery(query, engine, policy);
  if (!analysis.ok) {
    await logRejected(analysis.error, true);
    return errorResult(analysis.error, analysis.hint, policy.mode);
  }

  const effectiveLimit = Math.min(limit ?? MAX_ROWS, policy.limits.maxRows);
  const requestedLimit = effectiveLimit + 1;
  let finalQuery: string;
  try {
    finalQuery = applyRowCap(query, requestedLimit, engine);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logRejected(message, false);
    return errorResult(
      message,
      "Rewrite the query with one LIMIT clause, for example LIMIT 100 or LIMIT 100 OFFSET 0.",
      policy.mode,
    );
  }

  const start = Date.now();
  let result: DetailedResult<Record<string, unknown>>;
  try {
    const executor = await getExecutor(row.id, row as DbConfig);
    result = await withTimeout(
      executor.queryDetailed<Record<string, unknown>>(finalQuery, {
        timeoutMs: policy.limits.timeoutMs,
      }),
      // The server-side limit fires first; this guard covers engines without one.
      policy.limits.timeoutMs + 1000,
    );
  } catch (err) {
    const executionTimeMs = Date.now() - start;
    const raw = err instanceof Error ? err.message : String(err);
    const message = sanitizeErrorMessage(raw, policy);
    const timedOut = TIMEOUT_ERROR.test(raw);
    await db
      .insert(queryLogs)
      .values({
        databaseConnectionId: row.id,
        query: loggedQuery(finalQuery),
        executionTimeMs,
        rowCount: null,
        status: timedOut ? "timeout" : "error",
        error: message,
        source: options.source,
        ...clientColumns,
        privacyMode: policy.mode,
      })
      .catch(() => {});
    return { ...errorResult(message, errorHint(raw, engine), policy.mode), executionTimeMs };
  }
  const executionTimeMs = Date.now() - start;

  const fetchedRows = result.rows.map((item) => toJsonSafe(item) as Record<string, unknown>);
  const rowsTruncated = fetchedRows.length > effectiveLimit;
  const sanitized = sanitizeResult(
    policy,
    fetchedRows.slice(0, effectiveLimit),
    result.fields,
    analysis,
  );
  const sized = capResponseSize(sanitized.rows, policy.limits.maxResponseBytes);
  const truncatedBy = sized.truncated ? "response_size" : rowsTruncated ? "rows" : null;
  const summary = auditSummary(sanitized.report, truncatedBy);

  await db
    .insert(queryLogs)
    .values({
      databaseConnectionId: row.id,
      query: loggedQuery(finalQuery),
      executionTimeMs,
      rowCount: sized.rows.length,
      status: "success",
      error: null,
      source: options.source,
      ...clientColumns,
      privacyMode: policy.mode,
      privacySummary: JSON.stringify(summary),
    })
    .catch((err) =>
      console.error(
        "Failed to persist query audit log",
        err instanceof Error ? err.message : "unknown error",
      ),
    );

  const privacy: PrivacyPayloadSummary = {
    mode: policy.mode,
    masked_columns: summary.masked_columns,
    hashed_columns: summary.hashed_columns,
    blocked_columns: summary.blocked_columns,
    masked_values: summary.masked_values,
    value_detections: summary.value_detections,
  };
  return {
    payload: {
      row_count: sized.rows.length,
      truncated: truncatedBy !== null,
      columns: sanitized.columns,
      rows: sized.rows,
      privacy,
      hint: successHint(sized.rows.length, truncatedBy, effectiveLimit, policy, privacy),
    },
    isError: false,
    report: sanitized.report,
    executionTimeMs,
  };
}
