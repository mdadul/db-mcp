import { db } from "@server/db/client.ts";
import { queryLogs, type QueryLogStatus } from "@server/db/schema.ts";
import type { DbEngineType } from "@server/domain/dbEngine.ts";
import type { PrivacyPolicy } from "@server/privacy/policy.ts";
import { sanitizeQuery, sanitizeToolArgs } from "@server/services/activitySanitizer.ts";

import type { EnabledConnection } from "./connections.ts";

/** Everything a single query run needs besides its SQL text. */
export interface QueryRunContext {
  connection: EnabledConnection;
  engine: DbEngineType;
  policy: PrivacyPolicy;
  source: "mcp" | "app";
  client: { clientName: string | null; clientVersion: string | null };
}

export interface AuditEntry {
  /** Raw SQL or MongoDB DSL. It is sanitised before it is stored. */
  query: string;
  executionTimeMs: number;
  rowCount: number | null;
  status: QueryLogStatus;
  error: string | null;
  privacySummary?: string | null;
}

/**
 * Records one attempt in the audit log. A failed write must never change the query's result, so
 * the error is reported to the console and otherwise ignored.
 */
export async function writeAuditLog(ctx: QueryRunContext, entry: AuditEntry): Promise<void> {
  const storedQuery =
    ctx.engine === "mongodb"
      ? (sanitizeToolArgs(entry.query) ?? "")
      : sanitizeQuery(entry.query, ctx.engine);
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
