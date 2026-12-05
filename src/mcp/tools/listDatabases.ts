import { db } from "@server/db/client.ts";
import { databaseConnections } from "@server/db/schema.ts";
import { getGlobalPolicy } from "@server/privacy/store.ts";
import { eq } from "drizzle-orm";

export async function listDatabases(): Promise<string> {
  const [rows, policy] = await Promise.all([
    db
      .select({
        database_id: databaseConnections.id,
        name: databaseConnections.name,
        type: databaseConnections.type,
        database_name: databaseConnections.databaseName,
        environment: databaseConnections.environment,
        service_name: databaseConnections.serviceName,
      })
      .from(databaseConnections)
      .where(eq(databaseConnections.status, "enabled")),
    getGlobalPolicy(),
  ]);
  const databases = rows.map((row) => Object.assign(row, { privacy_mode: policy.mode }));

  if (databases.length === 0) {
    return JSON.stringify({
      databases: [],
      hint: "No databases configured. Ask the user to add one in the DB MCP app (Connections).",
    });
  }

  return JSON.stringify({
    databases,
    hint: "Use 'database_id' in all other tool calls. Call get_database_schema to list tables, then get_table_schema to inspect columns. 'privacy_mode' (strict, balanced or full) is how much sensitive data all connections return; get_table_schema marks protected columns.",
  });
}
