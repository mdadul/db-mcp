import type { DbEngineType } from "@server/domain/dbEngine.ts";
import { currentMcpClient } from "@server/mcp/clientIdentity.ts";
import { driverErrorHint, lintQuery } from "@server/query/dialectLint.ts";
import { toJsonSafe } from "@server/query/jsonSafe.ts";
import {
  assertReadOnly,
  capRowCount,
  DEFAULT_ROW_LIMIT,
  ROW_RETURNING_STATEMENT,
  totalCountQuery,
} from "@server/query/safety.ts";
import { findEnabledConnection, type EnabledConnection } from "@server/services/connections.ts";
import { getExecutor } from "@server/services/connPool.ts";
import type { DetailedResult } from "@server/services/dbExecutor.ts";
import { writeAuditLog, type QueryRunContext } from "@server/services/queryAudit.ts";

import { clampTimeoutMs } from "./constants.ts";
import {
  auditSummary,
  capResponseSize,
  sanitizeErrorMessage,
  sanitizeResult,
  type PrivacyReport,
} from "./engine.ts";
import type { PrivacyMode, PrivacyPolicy } from "./policy.ts";
import type { QueryAnalysis } from "./queryAnalysis.ts";
import { errorHint, isTimeoutMessage, successHint, timeoutHint, totalHint } from "./queryHints.ts";
import type { PrivacyPayloadSummary, QueryErrorPayload, QueryPayload } from "./queryPayload.ts";
import { analyzeQuery } from "./sqlAnalysis.ts";
import { getGlobalPolicy } from "./store.ts";

export type { QueryPayload } from "./queryPayload.ts";

// ---------------------------------------------------------------------------
// The single path by which query results reach an AI client. The MCP tool returns
// `payload` as is, and the app's data preview shows the same payload, so the preview is
// exactly what the AI would receive rather than an approximation.
// ---------------------------------------------------------------------------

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

type TimeoutDetails = Pick<QueryErrorPayload, "timeout_ms" | "elapsed_ms" | "cancelled_by">;

function errorResult(
  error: string,
  hint: string,
  mode?: PrivacyMode,
  details: Partial<TimeoutDetails> = {},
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
    // Cap a caller-supplied limit before fetching, not after. A missing or out-of-range limit
    // becomes the cap.
    const dsl = JSON.parse(query) as { limit?: unknown };
    if (typeof dsl.limit !== "number" || dsl.limit > cap || dsl.limit < 1) {
      dsl.limit = cap;
    }
    return JSON.stringify(dsl);
  }
  if (!ROW_RETURNING_STATEMENT.test(query)) return query;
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

/**
 * Counts every row the query would return without its LIMIT. Runs under the same timeout, so a
 * count that does not finish reports a note instead of a number.
 */
async function countMatchingRows(
  connection: EnabledConnection,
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
    const executor = await getExecutor(connection.id, connection);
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

type ExecutedQueryAnalysis = Extract<QueryAnalysis, { ok: true }>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Records a request that was refused before it reached the database, and returns the refusal. */
async function reject(
  ctx: QueryRunContext,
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
  connection: EnabledConnection,
  sql: string,
  timeoutMs: number,
): Promise<DetailedResult<Record<string, unknown>>> {
  const executor = await getExecutor(connection.id, connection);
  return withTimeout(
    executor.queryDetailed<Record<string, unknown>>(sql, { timeoutMs }),
    // The server-side limit fires first; this guard covers engines without one.
    timeoutMs + CLIENT_GUARD_MARGIN_MS,
  );
}

/** Turns a failed execution into an error result, with timeout details when it timed out. */
async function reportExecutionFailure(
  ctx: QueryRunContext,
  sql: string,
  err: unknown,
  timeoutMs: number,
  executionTimeMs: number,
): Promise<ProtectedQueryResult> {
  const raw = errorMessage(err);
  const message = sanitizeErrorMessage(raw, ctx.policy);
  const clientGuard = err instanceof ClientGuardTimeoutError;
  const timedOut = clientGuard || isTimeoutMessage(raw);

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
  const cancelledBy: QueryErrorPayload["cancelled_by"] = clientGuard ? "client_guard" : "database";
  const details: Partial<TimeoutDetails> = timedOut
    ? { timeout_ms: timeoutMs, elapsed_ms: executionTimeMs, cancelled_by: cancelledBy }
    : {};
  return { ...errorResult(message, hint, ctx.policy.mode, details), executionTimeMs };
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
  ctx: QueryRunContext,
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
  const lookup = await findEnabledConnection(id);
  if (!lookup.ok) return errorResult(lookup.error, lookup.hint);
  const connection = lookup.connection;
  const engine = connection.type;

  const policy = options.policy ?? (await getGlobalPolicy());
  // Only AI client queries are attributed; the app's preview runs outside an MCP request.
  const client = options.source === "mcp" ? currentMcpClient() : null;
  const ctx: QueryRunContext = {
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

  const effectiveLimit = Math.min(limit ?? DEFAULT_ROW_LIMIT, policy.limits.maxRows);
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
