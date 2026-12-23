import { db } from "@server/db/client.ts";
import { databaseConnections, type DatabaseConnectionRow } from "@server/db/schema.ts";
import { NotFoundError, BadRequestError } from "@server/errors.ts";
import { toJsonSafe } from "@server/query/jsonSafe.ts";
import { getExecutor } from "@server/services/connPool.ts";
import { type DbConfig } from "@server/services/dbExecutor.ts";
import { eq } from "drizzle-orm";

import { isDbEngineType } from "./types.ts";
import type { DatabaseConnection } from "./types.ts";

type Row = DatabaseConnectionRow;

export function dbConfig(row: Row): DbConfig {
  if (!isDbEngineType(row.type)) {
    throw new BadRequestError(`Unsupported database engine "${row.type}"`);
  }
  return { ...row, type: row.type };
}

/** Strip credentials and convert Date → ISO string for the API response. */
export function sanitize(row: Row, lastUsedByAi: Date | null = null): DatabaseConnection {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host,
    port: row.port,
    databaseName: row.databaseName,
    username: row.username,
    ssl: row.ssl,
    serviceName: row.serviceName,
    environment: row.environment,
    folder: row.folder,
    description: row.description,
    favourite: row.favourite,
    status: row.status,
    lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
    lastTestStatus:
      row.lastTestStatus === "reachable" || row.lastTestStatus === "unreachable"
        ? row.lastTestStatus
        : null,
    lastTestMessage: row.lastTestMessage,
    lastTestLatencyMs: row.lastTestLatencyMs,
    serverVersion: row.serverVersion,
    lastUsedByAiAt: lastUsedByAi?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Sanitize a driver error so credentials are never leaked. */
export function sanitizeError(err: unknown): string {
  // Handle empty errors
  if (!err) return "Unknown error occurred";

  const msg = err instanceof Error ? err.message : String(err);

  // Return empty string check
  if (!msg || msg.trim() === "") {
    // Try to extract error code or type info
    const errorCode = (err as { code?: unknown }).code;
    if (err instanceof Error && errorCode) {
      const code = String(errorCode);
      const hints: Record<string, string> = {
        ECONNREFUSED: "Connection refused - host or port is unreachable",
        ENOTFOUND: "Host not found - check hostname spelling",
        ETIMEDOUT: "Connection timeout - network is slow or host is down",
        EACCES: "Access denied - check credentials",
        ER_ACCESS_DENIED_ERROR: "Access denied - invalid username or password",
        ER_BAD_DB_ERROR: "Database not found - check database name",
        ER_NO_TABLES_USED: "Query error - invalid SQL",
      };
      return hints[code] || `Connection error (${code})`;
    }
    return "Connection failed - no additional error details available";
  }

  return msg.replace(/password=['"][^'"]*['"]/gi, "password=***");
}

export async function findOrThrow(id: string): Promise<Row> {
  const [row] = await db.select().from(databaseConnections).where(eq(databaseConnections.id, id));
  if (!row) throw new NotFoundError("Database", id);
  return row;
}

/**
 * The row an INSERT or UPDATE ... RETURNING wrote. An update returns no row when the connection
 * was deleted after it was read, which surfaces as a 404 like any other missing connection.
 */
export function writtenRow(rows: Row[], id?: string): Row {
  const [row] = rows;
  if (row) return row;
  if (id) throw new NotFoundError("Database", id);
  throw new Error("The database connection was not saved");
}

// ---------------------------------------------------------------------------
// Service functions
// ---------------------------------------------------------------------------

export function safeNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function normalizeRows<T extends Record<string, unknown>>(rows: T[]): T[] {
  return rows.map((row) => toJsonSafe(row) as T);
}

export async function getEnabledExecutor(
  id: string,
): Promise<{ row: Row; executor: Awaited<ReturnType<typeof getExecutor>> }> {
  const row = await findOrThrow(id);
  if (row.status !== "enabled")
    throw new BadRequestError(
      `Database "${row.name}" is disabled`,
      "Enable the connection before browsing or querying it.",
    );
  return { row, executor: await getExecutor(row.id, dbConfig(row)) };
}
