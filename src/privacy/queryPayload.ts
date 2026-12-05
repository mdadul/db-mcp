import type { PrivacyAuditSummary } from "./engine.ts";
import type { PrivacyMode } from "./policy.ts";

// The shape of query results and errors returned to AI clients. The MCP tool and the app preview
// both use these types, so a change here is a change to what the AI receives.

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
