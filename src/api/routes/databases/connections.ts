import { db } from "@server/db/client.ts";
import { databaseConnections, queryLogs, toolCalls } from "@server/db/schema.ts";
import { BadRequestError } from "@server/errors.ts";
import { removeConnection } from "@server/services/connPool.ts";
import { encrypt } from "@server/services/credentials.ts";
import { eq, sql } from "drizzle-orm";

import { findOrThrow, sanitize, writtenRow } from "./shared.ts";
import type {
  CreateDatabaseInput,
  UpdateDatabaseInput,
  DatabaseConnection,
  DbEngineType,
} from "./types.ts";

export async function listDatabases(): Promise<DatabaseConnection[]> {
  const rows = await db.select().from(databaseConnections).orderBy(databaseConnections.createdAt);
  const lastUsed = await lastAiUseByConnection();
  return rows.map((row) => sanitize(row, lastUsed.get(row.id) ?? null));
}

/** Latest MCP query or tool call per connection. App queries do not count as AI use. */
async function lastAiUseByConnection(): Promise<Map<string, Date>> {
  const [queryUse, toolUse] = await Promise.all([
    db
      .select({
        id: queryLogs.databaseConnectionId,
        last: sql<number | null>`max(${queryLogs.createdAt})`,
      })
      .from(queryLogs)
      .where(eq(queryLogs.source, "mcp"))
      .groupBy(queryLogs.databaseConnectionId),
    db
      .select({
        id: toolCalls.databaseConnectionId,
        last: sql<number | null>`max(${toolCalls.createdAt})`,
      })
      .from(toolCalls)
      .groupBy(toolCalls.databaseConnectionId),
  ]);
  const result = new Map<string, Date>();
  for (const entry of [...queryUse, ...toolUse]) {
    if (!entry.id || entry.last === null || entry.last === undefined) continue;
    const at = new Date(Number(entry.last));
    const current = result.get(entry.id);
    if (!current || at > current) result.set(entry.id, at);
  }
  return result;
}

export async function getDatabase(id: string): Promise<DatabaseConnection> {
  return sanitize(await findOrThrow(id));
}

export async function createDatabase(input: CreateDatabaseInput): Promise<DatabaseConnection> {
  const encryptedCredentials = JSON.stringify(await encrypt(input.password));

  const rows = await db
    .insert(databaseConnections)
    .values({
      name: input.name,
      type: input.type,
      host: input.host,
      port: input.port,
      databaseName: input.databaseName,
      username: input.username,
      encryptedCredentials,
      ssl: input.ssl,
      serviceName: input.serviceName ?? null,
      environment: input.environment ?? null,
      folder: input.folder || null,
      description: input.description || null,
    })
    .returning();

  return sanitize(writtenRow(rows));
}

export async function updateDatabase(
  id: string,
  input: UpdateDatabaseInput,
): Promise<DatabaseConnection> {
  const existing = await findOrThrow(id); // 404 if not found
  if (input.type !== undefined && input.type !== existing.type) {
    throw new BadRequestError(
      "The database engine of an existing connection cannot be changed",
      "Create a new connection for the other engine.",
    );
  }

  const updates: Partial<typeof databaseConnections.$inferInsert> = {};

  if (input.name !== undefined) updates.name = input.name;
  if (input.host !== undefined) updates.host = input.host;
  if (input.port !== undefined) updates.port = input.port;
  if (input.databaseName !== undefined) updates.databaseName = input.databaseName;
  if (input.username !== undefined) updates.username = input.username;
  if (input.ssl !== undefined) updates.ssl = input.ssl;
  if (input.serviceName !== undefined) updates.serviceName = input.serviceName ?? null;
  if (input.environment !== undefined) updates.environment = input.environment ?? null;
  if (input.folder !== undefined) updates.folder = input.folder || null;
  if (input.description !== undefined) updates.description = input.description || null;
  if (input.favourite !== undefined) updates.favourite = input.favourite;
  if (input.password) {
    updates.encryptedCredentials = JSON.stringify(await encrypt(input.password));
  }

  // Invalidate the cached pool whenever any connection-relevant field changes
  const connectionFieldChanged =
    input.host !== undefined ||
    input.port !== undefined ||
    input.databaseName !== undefined ||
    input.username !== undefined ||
    input.ssl !== undefined ||
    Boolean(input.password);
  if (connectionFieldChanged) {
    await removeConnection(id);
  }

  updates.updatedAt = new Date();

  const rows = await db
    .update(databaseConnections)
    .set(updates)
    .where(eq(databaseConnections.id, id))
    .returning();

  return sanitize(writtenRow(rows, id));
}

export async function deleteDatabase(id: string): Promise<void> {
  await findOrThrow(id); // 404 if not found
  await removeConnection(id);
  await db.delete(databaseConnections).where(eq(databaseConnections.id, id));
}

export async function duplicateDatabase(
  id: string,
  input: { name?: string },
): Promise<DatabaseConnection> {
  const original = await findOrThrow(id);
  const baseName = input.name?.trim() || `${original.name} (copy)`;
  const copyStem = input.name?.trim() || original.name;
  let name = baseName;
  let suffix = 2;
  const taken = new Set(
    (await db.select({ name: databaseConnections.name }).from(databaseConnections)).map(
      (connection) => connection.name,
    ),
  );
  while (taken.has(name)) {
    name = `${copyStem} (copy ${suffix++})`;
  }
  const rows = await db
    .insert(databaseConnections)
    .values({
      name,
      type: original.type,
      host: original.host,
      port: original.port,
      databaseName: original.databaseName,
      username: original.username,
      encryptedCredentials: original.encryptedCredentials,
      ssl: original.ssl,
      serviceName: original.serviceName,
      environment: original.environment,
      status: original.status,
    })
    .returning();
  return sanitize(writtenRow(rows));
}

export async function getConnectionString(id: string): Promise<{ url: string }> {
  const row = await findOrThrow(id);
  const user = encodeURIComponent(row.username);
  const auth = user ? `${user}:****@` : "";
  const query = new URLSearchParams();
  if (row.ssl && row.type === "mysql") query.set("ssl", "true");
  if (row.ssl && row.type === "mongodb") query.set("tls", "true");
  if (row.ssl && (row.type === "postgresql" || row.type === "redshift"))
    query.set("sslmode", "require");
  const suffix = query.size ? `?${query.toString()}` : "";
  let url: string;
  switch (row.type as DbEngineType) {
    case "sqlite":
      url = row.databaseName === ":memory:" ? "sqlite::memory:" : `sqlite:${row.databaseName}`;
      break;
    case "mysql":
      url = `mysql://${auth}${row.host}:${row.port}/${encodeURIComponent(row.databaseName)}${suffix}`;
      break;
    case "mongodb":
      url = `mongodb://${auth}${row.host}:${row.port}/${encodeURIComponent(row.databaseName)}${suffix}`;
      break;
    case "redshift":
    case "postgresql":
      url = `postgresql://${auth}${row.host}:${row.port}/${encodeURIComponent(row.databaseName)}${suffix}`;
      break;
    default: {
      const exhaustive: never = row.type as never;
      throw new Error(`Unsupported database engine: ${exhaustive}`);
    }
  }
  return { url };
}

export async function setStatus(
  id: string,
  status: "enabled" | "disabled",
): Promise<DatabaseConnection> {
  await findOrThrow(id); // 404 if not found

  const rows = await db
    .update(databaseConnections)
    .set({ status, updatedAt: new Date() })
    .where(eq(databaseConnections.id, id))
    .returning();

  return sanitize(writtenRow(rows, id));
}

// ---------------------------------------------------------------------------
// Schema Inspection API
// ---------------------------------------------------------------------------
