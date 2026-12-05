import { isDbEngineType, type DbEngineType } from "@server/api/routes/databases/types.ts";
import { db } from "@server/db/client.ts";
import { databaseConnections, type DatabaseConnectionRow } from "@server/db/schema.ts";
import { eq } from "drizzle-orm";

/** A connection whose engine has been checked against the supported list. */
export type EnabledConnection = DatabaseConnectionRow & { type: DbEngineType };

export type ConnectionLookup =
  | { ok: true; connection: EnabledConnection }
  | { ok: false; error: string; hint: string };

/**
 * Loads a connection for an AI client request. Disabled connections and unknown engines are
 * refused here, so callers receive a typed connection or a message to return.
 */
export async function findEnabledConnection(databaseId: string): Promise<ConnectionLookup> {
  const [row] = await db
    .select()
    .from(databaseConnections)
    .where(eq(databaseConnections.id, databaseId));
  if (!row) {
    return {
      ok: false,
      error: `Database "${databaseId}" not found.`,
      hint: "Call list_databases to get valid database_id values.",
    };
  }
  if (row.status !== "enabled") {
    return {
      ok: false,
      error: `Database "${row.name}" is disabled.`,
      hint: "Ask the user to enable the database in DB MCP (Connections) before querying.",
    };
  }
  if (!isDbEngineType(row.type)) {
    return {
      ok: false,
      error: `Database "${row.name}" has an unsupported engine.`,
      hint: "Edit the connection in DB MCP and choose a supported engine.",
    };
  }
  return { ok: true, connection: { ...row, type: row.type } };
}
