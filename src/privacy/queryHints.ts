/** Hint text for query outcomes. Each function returns the same wording for every engine it covers. */

import type { DbEngineType } from "@server/domain/dbEngine.ts";

import { LIMIT_BOUNDS } from "./constants.ts";
import type { PrivacyPolicy } from "./policy.ts";
import type { PrivacyPayloadSummary } from "./queryPayload.ts";

/** Messages that engines use when a query ran out of time: PostgreSQL, MySQL, MongoDB and our guard. */
const TIMEOUT_MESSAGE =
  /timed out|time ?out|statement timeout|max_execution_time|maximum statement execution time|exceeded time limit|MaxTimeMSExpired/i;

export function errorHint(message: string, engine: DbEngineType): string {
  if (isTimeoutMessage(message))
    return "The query exceeded this connection's execution time limit. Narrow it with filters or a smaller result set.";
  if (engine === "mongodb")
    return "Check your collection name and filter syntax. Use get_table_schema to see inferred fields and indexes.";
  return "Check SQL syntax and table and column names. If get_table_schema also fails, read the columns from information_schema.columns with execute_read_query.";
}

export function timeoutHint(timeoutMs: number, clientGuard: boolean): string {
  const seconds = timeoutMs / 1000;
  const next = `Narrow it with a WHERE filter or an earlier aggregate, or pass a larger timeout_ms (max ${LIMIT_BOUNDS.timeoutMs.max}).`;
  return clientGuard
    ? `The database did not return within ${seconds}s, and the query may still be running on the server. ${next}`
    : `The database cancelled the query after ${seconds}s. ${next}`;
}

export function successHint(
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

export function totalHint(
  total: { rows: number | null; note: string | null },
  returned: number,
): string {
  if (total.rows !== null) return ` ${total.rows} row(s) match in total; ${returned} returned.`;
  return total.note ? ` ${total.note}` : "";
}

export function isTimeoutMessage(message: string): boolean {
  return TIMEOUT_MESSAGE.test(message);
}

/**
 * Note for a total count that could not be produced. Only a timeout is reported as one. Any other
 * failure gets a generic note, because a driver message can contain row values.
 */
export function totalCountFailureNote(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const clientGuardTimeout = err instanceof Error && err.name === "ClientGuardTimeoutError";
  if (clientGuardTimeout || isTimeoutMessage(message)) {
    return "The total row count did not finish within the timeout. Narrow the date window and try again.";
  }
  return "The total row count could not be read. Check the query, or narrow it with a WHERE clause and try again.";
}
