import { zValidator } from "@hono/zod-validator";
import { db } from "@server/db/client.ts";
import { databaseConnections, queryLogs, toolCalls } from "@server/db/schema.ts";
import { describeMcpClient } from "@server/mcp/clientCatalog.ts";
import { PII_CATEGORIES, type PrivacyAuditSummary } from "@server/privacy/constants.ts";
import { sanitizeToolArgs } from "@server/services/activitySanitizer.ts";
import { and, count, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { Hono } from "hono";

import { toCsv } from "./csv.ts";
import { activityExportSchema, activityQuerySchema, type ActivityFilters } from "./schema.ts";

/** Largest export. Larger histories are truncated and flagged in the response. */
const ACTIVITY_EXPORT_LIMIT = 10_000;
const EXPORT_COLUMNS = [
  "createdAt",
  "source",
  "client",
  "kind",
  "tool",
  "databaseName",
  "status",
  "durationMs",
  "rows",
  "error",
  "hint",
  "args",
  "privacyMode",
  "privacy",
] as const;

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const countOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/**
 * Reads query_logs.privacy_summary. Only the known name and count fields are copied, so nothing
 * else stored in the column can reach the API, the UI or an export.
 */
function parsePrivacySummary(value: string | null): PrivacyAuditSummary | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  const detections: PrivacyAuditSummary["value_detections"] = {};
  if (typeof raw.value_detections === "object" && raw.value_detections !== null) {
    for (const category of PII_CATEGORIES) {
      const detected = countOf((raw.value_detections as Record<string, unknown>)[category]);
      if (detected > 0) detections[category] = detected;
    }
  }
  return {
    masked_columns: stringList(raw.masked_columns),
    hashed_columns: stringList(raw.hashed_columns),
    blocked_columns: stringList(raw.blocked_columns),
    masked_values: countOf(raw.masked_values),
    value_detections: detections,
    blocked_nested_fields: countOf(raw.blocked_nested_fields),
    truncated_by:
      raw.truncated_by === "rows" || raw.truncated_by === "response_size" ? raw.truncated_by : null,
    rejected: raw.rejected === true,
  };
}

/** True when the privacy policy changed what the AI client received. */
const dataProtected = sql`(
  json_array_length(${queryLogs.privacySummary}, '$.masked_columns')
  + json_array_length(${queryLogs.privacySummary}, '$.hashed_columns')
  + json_array_length(${queryLogs.privacySummary}, '$.blocked_columns')
  + coalesce(json_extract(${queryLogs.privacySummary}, '$.blocked_nested_fields'), 0) > 0
  OR json_extract(${queryLogs.privacySummary}, '$.value_detections') <> '{}'
)`;
const policyRejected = sql`json_extract(${queryLogs.privacySummary}, '$.rejected') = 1`;

function errorHint(error: string | null, status: string, privacyRejected = false): string | null {
  if (privacyRejected) {
    return "The global privacy policy rejected this query before it ran. If the AI client needs this data, change the privacy mode or column rules in Settings.";
  }
  if (!error && status !== "error" && status !== "timeout" && status !== "blocked") return null;
  if (!error && status === "error") {
    return "The operation failed. Check the database connection and schema, then retry.";
  }
  if (!error && status === "blocked") {
    return "Only read-only queries are allowed. Use a SELECT query and retry.";
  }
  const message = error?.toLowerCase() ?? "";
  if (status === "timeout" || message.includes("timeout") || message.includes("timed out")) {
    return "The query exceeded its time limit. Narrow the query or check database responsiveness, then retry.";
  }
  if (message.includes("syntax") || message.includes("parse")) {
    return "Check the query syntax and verify table and column names with the schema tools.";
  }
  if (message.includes("connection refused") || message.includes("econnrefused")) {
    return "Check that the database is running and that its host and port are reachable.";
  }
  if (message.includes("access denied") || message.includes("permission")) {
    return "Check that the database user has permission to run this read-only query.";
  }
  if (status === "blocked" || message.includes("only select")) {
    return "Only read-only queries are allowed. Use a SELECT query and retry.";
  }
  return error
    ? "Review the error and query details, then verify the database schema before retrying."
    : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The upper bound of `to`. A date-only value names a whole day (UTC), so it includes every row on
 * that day. A timestamp is an exact bound.
 */
function upperBound(column: typeof queryLogs.createdAt | typeof toolCalls.createdAt, to: string) {
  if (DATE_ONLY.test(to)) return lt(column, new Date(Date.parse(to) + DAY_MS));
  return lte(column, new Date(to));
}

function dateBounds(
  column: typeof queryLogs.createdAt | typeof toolCalls.createdAt,
  filters: ActivityFilters,
) {
  return [
    ...(filters.from ? [gte(column, new Date(filters.from))] : []),
    ...(filters.to ? [upperBound(column, filters.to)] : []),
  ];
}

/** Filter conditions for the query log and tool call tables. */
function activityConditions(filters: ActivityFilters) {
  const { databaseId, status, tool, source, privacy, client } = filters;
  const queryConditions = [
    ...(privacy === "protected" ? [dataProtected] : []),
    ...(privacy === "rejected" ? [policyRejected] : []),
    ...(databaseId ? [eq(queryLogs.databaseConnectionId, databaseId)] : []),
    ...(status ? [eq(queryLogs.status, status)] : []),
    ...(tool ? [sql`coalesce(${queryLogs.toolName}, 'execute_read_query') = ${tool}`] : []),
    ...(source ? [eq(queryLogs.source, source)] : []),
    ...(client ? [eq(queryLogs.clientName, client)] : []),
    ...dateBounds(queryLogs.createdAt, filters),
  ];
  const toolConditions = [
    ...(databaseId ? [eq(toolCalls.databaseConnectionId, databaseId)] : []),
    ...(status === "success" || status === "error"
      ? [eq(toolCalls.status, status)]
      : status
        ? [sql`0 = 1`]
        : []),
    ...(tool ? [eq(toolCalls.tool, tool)] : []),
    ...(source === "app" ? [sql`0 = 1`] : []),
    ...(client ? [eq(toolCalls.clientName, client)] : []),
    // Tool calls carry no privacy summary, so a privacy filter matches only queries.
    ...(privacy ? [sql`0 = 1`] : []),
    ...dateBounds(toolCalls.createdAt, filters),
  ];
  return { queryConditions, toolConditions };
}

/** Merged, newest-first activity for the given filters. `limit` is the number of rows returned from `offset`. */
async function loadActivity(filters: ActivityFilters, limit: number, offset: number) {
  const { queryConditions, toolConditions } = activityConditions(filters);

  const queryItems = db
    .select({
      id: queryLogs.id,
      source: queryLogs.source,
      kind: sql<"query">`'query'`,
      tool: sql<string>`coalesce(${queryLogs.toolName}, 'execute_read_query')`,
      databaseConnectionId: queryLogs.databaseConnectionId,
      databaseName: databaseConnections.name,
      status: queryLogs.status,
      createdAt: queryLogs.createdAt,
      durationMs: queryLogs.executionTimeMs,
      rows: queryLogs.rowCount,
      error: queryLogs.error,
      args: sql<string | null>`null`,
      privacyMode: queryLogs.privacyMode,
      privacySummary: queryLogs.privacySummary,
      clientName: queryLogs.clientName,
      clientVersion: queryLogs.clientVersion,
    })
    .from(queryLogs)
    .leftJoin(databaseConnections, eq(queryLogs.databaseConnectionId, databaseConnections.id))
    .where(queryConditions.length ? and(...queryConditions) : undefined);

  const toolItems = db
    .select({
      id: toolCalls.id,
      source: sql<"mcp">`'mcp'`,
      kind: sql<"tool">`'tool'`,
      tool: toolCalls.tool,
      databaseConnectionId: toolCalls.databaseConnectionId,
      databaseName: databaseConnections.name,
      status: toolCalls.status,
      createdAt: toolCalls.createdAt,
      durationMs: sql<number | null>`null`,
      rows: sql<number | null>`null`,
      error: sql<string | null>`null`,
      args: toolCalls.args,
      privacyMode: sql<string | null>`null`,
      privacySummary: sql<string | null>`null`,
      clientName: toolCalls.clientName,
      clientVersion: toolCalls.clientVersion,
    })
    .from(toolCalls)
    .leftJoin(databaseConnections, eq(toolCalls.databaseConnectionId, databaseConnections.id))
    .where(toolConditions.length ? and(...toolConditions) : undefined);

  const fetchLimit = limit + offset;
  const [queryRows, toolRows, queryCount, toolCount] = await Promise.all([
    queryItems.orderBy(desc(queryLogs.createdAt)).limit(fetchLimit),
    toolItems.orderBy(desc(toolCalls.createdAt)).limit(fetchLimit),
    db
      .select({ total: count() })
      .from(queryLogs)
      .where(queryConditions.length ? and(...queryConditions) : undefined),
    db
      .select({ total: count() })
      .from(toolCalls)
      .where(toolConditions.length ? and(...toolConditions) : undefined),
  ]);

  const items = [...queryRows, ...toolRows]
    .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
    .slice(offset, offset + limit)
    .map((item) => {
      const privacy = parsePrivacySummary(item.privacySummary);
      return {
        id: item.id,
        source: item.source,
        /** AI client that made the request, as it named itself. Null for app activity and old logs. */
        client: describeMcpClient(item.clientName, item.clientVersion),
        kind: item.kind,
        tool: item.tool,
        databaseConnectionId: item.databaseConnectionId,
        databaseName: item.databaseName,
        status: item.status,
        createdAt: item.createdAt.toISOString(),
        durationMs: item.durationMs,
        rows: item.rows,
        error: item.error,
        args: sanitizeToolArgs(item.args),
        privacyMode: item.privacyMode,
        privacy,
        hint: errorHint(item.error, item.status, privacy?.rejected === true),
      };
    });
  return { items, total: (queryCount[0]?.total ?? 0) + (toolCount[0]?.total ?? 0) };
}

/** AI clients that appear in the activity log, for the client filter. */
async function loadClients() {
  const rows = await db.all<{ name: string; version: string | null; lastSeen: number }>(sql`
    SELECT name, version, max(created_at) AS lastSeen FROM (
      SELECT ${queryLogs.clientName} AS name, ${queryLogs.clientVersion} AS version, ${queryLogs.createdAt} AS created_at
        FROM ${queryLogs} WHERE ${queryLogs.clientName} IS NOT NULL
      UNION ALL
      SELECT ${toolCalls.clientName}, ${toolCalls.clientVersion}, ${toolCalls.createdAt}
        FROM ${toolCalls} WHERE ${toolCalls.clientName} IS NOT NULL
    ) GROUP BY name ORDER BY lastSeen DESC LIMIT 100`);
  return rows.flatMap((row) => describeMcpClient(row.name, row.version) ?? []);
}

export const activityRoutes = new Hono()
  .get("/", zValidator("query", activityQuerySchema), async (c) => {
    const { limit, offset, ...filters } = c.req.valid("query");
    return c.json(await loadActivity(filters, limit, offset));
  })
  .get("/clients", async (c) => c.json({ clients: await loadClients() }))
  // Export the filtered activity. Query text is never selected, so exported rows contain no SQL.
  .get("/export", zValidator("query", activityExportSchema), async (c) => {
    const { format, ...filters } = c.req.valid("query");
    const { items, total } = await loadActivity(filters, ACTIVITY_EXPORT_LIMIT, 0);
    const truncated = total > items.length;
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === "json") {
      c.header("Content-Disposition", `attachment; filename="db-mcp-activity-${stamp}.json"`);
      return c.json({
        exportedAt: new Date().toISOString(),
        filters,
        total,
        truncated,
        limit: ACTIVITY_EXPORT_LIMIT,
        items,
      });
    }
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="db-mcp-activity-${stamp}.csv"`);
    c.header("X-Truncated", String(truncated));
    // One readable cell for the client, e.g. "Cursor 1.0.0".
    const rows: Record<string, unknown>[] = items.map((item) =>
      Object.assign({}, item, {
        client: item.client
          ? [item.client.label, item.client.version].filter(Boolean).join(" ")
          : null,
      }),
    );
    return c.body(toCsv(rows, EXPORT_COLUMNS));
  });
