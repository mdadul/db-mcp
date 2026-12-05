import { eq } from "drizzle-orm";

import type { DbEngineType } from "../api/routes/databases/types.ts";
import { db } from "../db/client.ts";
import { sanitizeQuery, sanitizeToolArgs } from "../db/logToolCall.ts";
import { databaseConnections, queryLogs } from "../db/schema.ts";
import { currentMcpClient } from "../mcp/clientIdentity.ts";
import { driverErrorHint, lintQuery } from "../query/dialectLint.ts";
import { toJsonSafe } from "../query/jsonSafe.ts";
import {
  assertReadOnly,
  capRowCount,
  injectLimit,
  MAX_ROWS,
  totalCountQuery,
} from "../query/safety.ts";
import { getExecutor } from "../services/connPool.ts";
import type { DbConfig, DetailedResult } from "../services/dbExecutor.ts";
import { clampTimeoutMs } from "./constants.ts";
import {
  auditSummary,
  capResponseSize,
  sanitizeErrorMessage,
  sanitizeResult,
  type PrivacyAuditSummary,
  type PrivacyReport,
} from "./engine.ts";
import type { PrivacyMode, PrivacyPolicy } from "./policy.ts";
import { analyzeQuery, type QueryAnalysis } from "./sqlAnalysis.ts";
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
  /** Rows the query was allowed to return. The total number of matching rows is not computed. */
  row_limit: number;
  /** True when more rows matched than were returned (row limit or response size). */
  has_more: boolean;
  /** True only when every matching row is in `rows`. */
  complete: boolean;
  /** Total matching rows, or null unless the caller asked for it (include_total) and it finished. */
  total_rows: number | null;
  columns: string[];
  rows: Record<string, unknown>[];
  privacy: PrivacyPayloadSummary;
  hint: string;
}

export interface QueryErrorPayload {
  error: string;
  hint: string;
  privacy?: { mode: PrivacyMode };
  /** Set on timeouts: the timeout that applied, how long the query ran, and what stopped it. */
  timeout_ms?: number;
  elapsed_ms?: number;
  cancelled_by?: "database" | "client_guard";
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
  /** Also count every matching row. Runs the query a second time, under the same timeout. */
  includeTotal?: boolean;
  /**
   * Per-query timeout requested by the caller. It is clamped to the range the global policy
   * allows and defaults to the policy's timeoutMs.
   */
  timeoutMs?: number;
}

function errorResult(
  error: string,
  hint: string,
  mode?: PrivacyMode,
  details: Pick<QueryErrorPayload, "timeout_ms" | "elapsed_ms" | "cancelled_by"> = {},
): ProtectedQueryResult {
  return {
    payload: { error, hint, ...(mode ? { privacy: { mode } } : {}), ...details },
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

/** Extra time the client waits past the database timeout before giving up on its own. */
const CLIENT_GUARD_MARGIN_MS = 2000;

/** Raised when the client-side guard fires, so the database-side cancel is distinguishable. */
class ClientGuardTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Query timed out after ${timeoutMs / 1000}s waiting for the database (client guard)`);
    this.name = "ClientGuardTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new ClientGuardTimeoutError(timeoutMs)), timeoutMs);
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
  return "Check SQL syntax and table and column names. If get_table_schema also fails, read the columns from information_schema.columns with execute_read_query.";
}

function timeoutHint(timeoutMs: number, clientGuard: boolean): string {
  const seconds = timeoutMs / 1000;
  const next =
    "Narrow it with a WHERE filter or an earlier aggregate, or pass a larger timeout_ms (max 120000).";
  return clientGuard
    ? `The database did not return within ${seconds}s, and the query may still be running on the server. ${next}`
    : `The database cancelled the query after ${seconds}s. ${next}`;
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
      `Results capped at ${effectiveLimit} rows (the global policy allows up to ${policy.limits.maxRows} per query). More rows exist than were returned. Narrow the window (for example one month at a time) or add a WHERE clause, or pass include_total for the exact count.`,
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

/**
 * Counts every row the query would return without its LIMIT. Runs under the same timeout, so a
 * count that does not finish reports a note instead of a number.
 */
async function countMatchingRows(
  connection: typeof databaseConnections.$inferSelect,
  engine: DbEngineType,
  query: string,
  timeoutMs: number,
): Promise<{ rows: number | null; note: string | null }> {
  if (engine === "mongodb") {
    return { rows: null, note: "A total row count is not available for MongoDB queries." };
  }
  const countSql = totalCountQuery(query, engine);
  if (countSql === null) {
    return {
      rows: null,
      note: "A total row count is not available for this query form. Narrow it with a WHERE clause and check again.",
    };
  }
  try {
    const executor = await getExecutor(connection.id, connection as DbConfig);
    const counted = await withTimeout(
      executor.queryDetailed<{ total_rows: unknown }>(countSql, { timeoutMs }),
      timeoutMs + CLIENT_GUARD_MARGIN_MS,
    );
    const value = Number(counted.rows[0]?.total_rows);
    return Number.isFinite(value)
      ? { rows: value, note: null }
      : { rows: null, note: "The total row count could not be read." };
  } catch {
    return {
      rows: null,
      note: "The total row count did not finish within the timeout. Narrow the date window and try again.",
    };
  }
}

type Connection = typeof databaseConnections.$inferSelect;
type ExecutedQueryAnalysis = Extract<QueryAnalysis, { ok: true }>;

/** Everything a single query run needs besides its SQL text. */
interface QueryContext {
  connection: Connection;
  engine: DbEngineType;
  policy: PrivacyPolicy;
  source: ProtectedQueryOptions["source"];
  client: { clientName: string | null; clientVersion: string | null };
}

interface AuditEntry {
  /** Raw SQL or MongoDB DSL. It is sanitised before it is stored. */
  query: string;
  executionTimeMs: number;
  rowCount: number | null;
  status: "success" | "blocked" | "error" | "timeout";
  error: string | null;
  privacySummary?: string | null;
}

/**
 * Records one attempt in the audit log. A failed write must never change the query's result, so
 * the error is reported to the console and otherwise ignored.
 */
async function writeAuditLog(ctx: QueryContext, entry: AuditEntry): Promise<void> {
  const storedQuery =
    ctx.engine === "mongodb" ? (sanitizeToolArgs(entry.query) ?? "") : sanitizeQuery(entry.query);
  await db
    .insert(queryLogs)
    .values({
      databaseConnectionId: ctx.connection.id,
      query: storedQuery,
      executionTimeMs: entry.executionTimeMs,
      rowCount: entry.rowCount,
      status: entry.status,
      error: entry.error,
      source: ctx.source,
      clientName: ctx.client.clientName,
      clientVersion: ctx.client.clientVersion,
      privacyMode: ctx.policy.mode,
      privacySummary: entry.privacySummary ?? null,
    })
    .catch((err) =>
      console.error(
        "Failed to persist query audit log",
        err instanceof Error ? err.message : "unknown error",
      ),
    );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Records a request that was refused before it reached the database, and returns the refusal. */
async function reject(
  ctx: QueryContext,
  query: string,
  message: string,
  hint: string,
  privacyRejected: boolean,
): Promise<ProtectedQueryResult> {
  await writeAuditLog(ctx, {
    query,
    executionTimeMs: 0,
    rowCount: null,
    status: "blocked",
    error: message,
    privacySummary: privacyRejected ? JSON.stringify(auditSummary(null, null, true)) : null,
  });
  return errorResult(message, hint, ctx.policy.mode);
}

/** Returns the reason a query is not read-only, or null when it is. */
function readOnlyViolation(query: string, engine: DbEngineType): string | null {
  try {
    assertReadOnly(query, engine);
    return null;
  } catch (err) {
    return errorMessage(err);
  }
}

function readOnlyHint(engine: DbEngineType): string {
  return engine === "mongodb"
    ? 'MongoDB queries must be a JSON DSL: {"collection":"orders","filter":{},"projection":{},"sort":{},"limit":20}. Write/code-executing operators are blocked.'
    : "Only SELECT, EXPLAIN, SHOW, and DESCRIBE statements are allowed. Write operations (INSERT, UPDATE, DELETE, DROP, etc.) are blocked.";
}

/** Runs the SQL on the connection's executor, racing it against the client-side guard. */
async function executeWithGuard(
  connection: Connection,
  sql: string,
  timeoutMs: number,
): Promise<DetailedResult<Record<string, unknown>>> {
  const executor = await getExecutor(connection.id, connection as DbConfig);
  return withTimeout(
    executor.queryDetailed<Record<string, unknown>>(sql, { timeoutMs }),
    // The server-side limit fires first; this guard covers engines without one.
    timeoutMs + CLIENT_GUARD_MARGIN_MS,
  );
}

/** Turns a failed execution into an error result, with timeout details when it timed out. */
async function reportExecutionFailure(
  ctx: QueryContext,
  sql: string,
  err: unknown,
  timeoutMs: number,
  executionTimeMs: number,
): Promise<ProtectedQueryResult> {
  const raw = errorMessage(err);
  const message = sanitizeErrorMessage(raw, ctx.policy);
  const clientGuard = err instanceof ClientGuardTimeoutError;
  const timedOut = clientGuard || TIMEOUT_ERROR.test(raw);

  await writeAuditLog(ctx, {
    query: sql,
    executionTimeMs,
    rowCount: null,
    status: timedOut ? "timeout" : "error",
    error: message,
  });

  const hint = timedOut
    ? timeoutHint(timeoutMs, clientGuard)
    : (driverErrorHint(raw, ctx.engine) ?? errorHint(raw, ctx.engine));
  const details = timedOut
    ? {
        timeout_ms: timeoutMs,
        elapsed_ms: executionTimeMs,
        cancelled_by: clientGuard ? ("client_guard" as const) : ("database" as const),
      }
    : {};
  return { ...errorResult(message, hint, ctx.policy.mode, details), executionTimeMs };
}

function totalHint(total: { rows: number | null; note: string | null }, returned: number): string {
  if (total.rows !== null) return ` ${total.rows} row(s) match in total; ${returned} returned.`;
  return total.note ? ` ${total.note}` : "";
}

interface SuccessInput {
  /** The SQL that ran, with its row cap applied. */
  sql: string;
  /** The caller's SQL, used to count the full result when requested. */
  query: string;
  result: DetailedResult<Record<string, unknown>>;
  analysis: ExecutedQueryAnalysis;
  effectiveLimit: number;
  executionTimeMs: number;
  timeoutMs: number;
  includeTotal: boolean;
}

/** Applies the privacy policy and size cap to the rows, records the run, and builds the payload. */
async function buildSuccessResult(
  ctx: QueryContext,
  input: SuccessInput,
): Promise<ProtectedQueryResult> {
  const { policy } = ctx;
  const fetchedRows = input.result.rows.map((item) => toJsonSafe(item) as Record<string, unknown>);
  const rowsTruncated = fetchedRows.length > input.effectiveLimit;
  const sanitized = sanitizeResult(
    policy,
    fetchedRows.slice(0, input.effectiveLimit),
    input.result.fields,
    input.analysis,
  );
  const sized = capResponseSize(sanitized.rows, policy.limits.maxResponseBytes);
  const truncatedBy = sized.truncated ? "response_size" : rowsTruncated ? "rows" : null;
  const summary = auditSummary(sanitized.report, truncatedBy);

  await writeAuditLog(ctx, {
    query: input.sql,
    executionTimeMs: input.executionTimeMs,
    rowCount: sized.rows.length,
    status: "success",
    error: null,
    privacySummary: JSON.stringify(summary),
  });

  const privacy: PrivacyPayloadSummary = {
    mode: policy.mode,
    masked_columns: summary.masked_columns,
    hashed_columns: summary.hashed_columns,
    blocked_columns: summary.blocked_columns,
    masked_values: summary.masked_values,
    value_detections: summary.value_detections,
  };
  const total = input.includeTotal
    ? await countMatchingRows(ctx.connection, ctx.engine, input.query, input.timeoutMs)
    : { rows: null, note: null };
  const hint =
    successHint(sized.rows.length, truncatedBy, input.effectiveLimit, policy, privacy) +
    totalHint(total, sized.rows.length);

  return {
    payload: {
      row_count: sized.rows.length,
      truncated: truncatedBy !== null,
      // Explicit pagination signals. The total is computed only when asked (include_total), so
      // has_more is the reliable way to tell a complete result from one that stopped at a limit.
      row_limit: input.effectiveLimit,
      has_more: truncatedBy !== null,
      complete: truncatedBy === null,
      total_rows: total.rows,
      columns: sanitized.columns,
      rows: sized.rows,
      privacy,
      hint,
    },
    isError: false,
    report: sanitized.report,
    executionTimeMs: input.executionTimeMs,
  };
}

/**
 * The single path from a database to an AI client: validate, cap the rows, run under a timeout,
 * then apply the privacy policy. Every outcome is written to the audit log.
 */
export async function runProtectedQuery(
  id: string,
  query: string,
  limit: number | undefined,
  options: ProtectedQueryOptions,
): Promise<ProtectedQueryResult> {
  const [connection] = await db
    .select()
    .from(databaseConnections)
    .where(eq(databaseConnections.id, id));
  if (!connection) {
    return errorResult(
      `Database "${id}" not found.`,
      "Call list_databases to get valid database_id values.",
    );
  }
  if (connection.status !== "enabled") {
    return errorResult(
      `Database "${connection.name}" is disabled.`,
      "Ask the user to enable the database in DB MCP (Connections) before querying.",
    );
  }

  const engine = connection.type as DbEngineType;
  const policy = options.policy ?? (await getGlobalPolicy());
  // Only AI client queries are attributed; the app's preview runs outside an MCP request.
  const client = options.source === "mcp" ? currentMcpClient() : null;
  const ctx: QueryContext = {
    connection,
    engine,
    policy,
    source: options.source,
    client: { clientName: client?.name ?? null, clientVersion: client?.version ?? null },
  };

  const readOnlyProblem = readOnlyViolation(query, engine);
  if (readOnlyProblem !== null) {
    return reject(ctx, query, readOnlyProblem, readOnlyHint(engine), false);
  }

  const analysis = analyzeQuery(query, engine, policy);
  if (!analysis.ok) return reject(ctx, query, analysis.error, analysis.hint, true);

  // Constructs the engine is known to reject are reported here, before a round trip.
  const lint = lintQuery(query, engine);
  if (lint) return reject(ctx, query, lint.error, lint.hint, false);

  const effectiveLimit = Math.min(limit ?? MAX_ROWS, policy.limits.maxRows);
  let sql: string;
  try {
    sql = applyRowCap(query, effectiveLimit + 1, engine);
  } catch (err) {
    return reject(
      ctx,
      query,
      errorMessage(err),
      "Rewrite the query with one LIMIT clause, for example LIMIT 100 or LIMIT 100 OFFSET 0.",
      false,
    );
  }

  const timeoutMs = clampTimeoutMs(options.timeoutMs, policy.limits.timeoutMs);
  const start = Date.now();
  let result: DetailedResult<Record<string, unknown>>;
  try {
    result = await executeWithGuard(connection, sql, timeoutMs);
  } catch (err) {
    return reportExecutionFailure(ctx, sql, err, timeoutMs, Date.now() - start);
  }

  return buildSuccessResult(ctx, {
    sql,
    query,
    result,
    analysis,
    effectiveLimit,
    executionTimeMs: Date.now() - start,
    timeoutMs,
    includeTotal: options.includeTotal ?? false,
  });
}
