import { db } from "@server/db/client.ts";
import { databaseConnections } from "@server/db/schema.ts";
import { removeConnection } from "@server/services/connPool.ts";
import { decrypt, encrypt } from "@server/services/credentials.ts";
import { createExecutor, type DbConfig } from "@server/services/dbExecutor.ts";
import { eq } from "drizzle-orm";

import { dbConfig, findOrThrow, sanitizeError } from "./shared.ts";
import type { TestResult, DbEngineType, TestConnectionInput } from "./types.ts";

export async function testConnection(
  id: string,
): Promise<TestResult & { code?: string; serverVersion?: string }> {
  const row = await findOrThrow(id);
  const result = await testConnectionConfig(dbConfig(row));
  await removeConnection(id);
  await db
    .update(databaseConnections)
    .set({
      lastTestedAt: new Date(),
      lastTestStatus: result.success ? "reachable" : "unreachable",
      lastTestMessage: result.success ? null : result.message,
      lastTestLatencyMs: result.latencyMs ?? null,
      serverVersion: result.serverVersion ?? row.serverVersion,
    })
    .where(eq(databaseConnections.id, id));
  return result;
}

const TEST_CONNECTION_TIMEOUT_MS = 10_000;
/** The server version is informational, so its lookup never waits longer than this. */
const VERSION_LOOKUP_MAX_MS = 1_500;

async function testConnectionConfig(
  config: DbConfig,
): Promise<TestResult & { code?: string; serverVersion?: string }> {
  const startedAt = Date.now();
  let executor: Awaited<ReturnType<typeof createExecutor>> | undefined;
  try {
    const connecting = createExecutor(config);
    executor = await withTimeout(
      connecting,
      TEST_CONNECTION_TIMEOUT_MS,
      "DB_MCP_TEST_TIMEOUT",
    ).catch((error: unknown) => {
      void connecting.then(
        (lateExecutor) => lateExecutor.close().catch(() => undefined),
        () => undefined,
      );
      throw error;
    });
    const probe = config.type === "mongodb" ? JSON.stringify({ op: "ping" }) : "SELECT 1";
    const remaining = Math.max(1, TEST_CONNECTION_TIMEOUT_MS - (Date.now() - startedAt));
    await withTimeout(executor.query(probe), remaining, "DB_MCP_TEST_TIMEOUT");
    const versionBudget = Math.max(
      1,
      Math.min(VERSION_LOOKUP_MAX_MS, TEST_CONNECTION_TIMEOUT_MS - (Date.now() - startedAt)),
    );
    const serverVersion = await withTimeout(
      readServerVersion(executor, config.type),
      versionBudget,
      "DB_MCP_VERSION_TIMEOUT",
    ).catch(() => undefined);
    return {
      success: true,
      message: `Connection successful (${Date.now() - startedAt}ms)`,
      latencyMs: Date.now() - startedAt,
      ...(serverVersion ? { serverVersion } : {}),
    };
  } catch (error) {
    const code = extractErrorCode(error);
    console.error(`[TEST] Connection failed (${code || "unknown"})`);
    return {
      success: false,
      message: isTimeout(error) ? "Connection test timed out" : sanitizeError(error),
      latencyMs: Date.now() - startedAt,
      hint: connectionErrorHint(code, error),
      ...(code ? { code } : {}),
    };
  } finally {
    if (executor) await executor.close().catch(() => undefined);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extractErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "";
  const coded = error as Error & { code?: string; cause?: { code?: string } };
  if (coded.code) return coded.code;
  if (coded.cause?.code) return coded.cause.code;
  return error.message.match(/\b(E[A-Z0-9_]+|28P01)\b/)?.[1] ?? "";
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("TIMEOUT") || error.message.toLowerCase().includes("timeout"))
  );
}

function connectionErrorHint(code: string, error: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (isTimeout(error) || code === "ETIMEDOUT")
    return "Connection timed out. Check host, port, firewall, VPN, and whether the database accepts remote connections.";
  if (code === "ECONNREFUSED")
    return "Check that the host and port are correct, the database is running, and firewall or VPN rules allow the connection.";
  if (code === "ENOTFOUND")
    return "Hostname could not be resolved. Check the hostname and network/VPN settings.";
  if (code === "ENETUNREACH")
    return "The host is not reachable over the current network. Check VPN and firewall settings.";
  if (
    code === "28P01" ||
    code === "ER_ACCESS_DENIED_ERROR" ||
    /authentication failed|password authentication/i.test(message)
  )
    return "Authentication failed. Check the username and password.";
  if (
    code === "ER_BAD_DB_ERROR" ||
    code === "3D000" ||
    /database .* does not exist|unknown database/i.test(message)
  )
    return "Database was not found. Check the database name and permissions.";
  if (/certificate|self[ -]signed|ssl|tls/i.test(message))
    return "SSL/TLS negotiation failed. Check the SSL setting and certificate requirements for this server.";
  return "Check the connection settings, credentials, SSL requirements, and network access.";
}

async function readServerVersion(
  executor: Awaited<ReturnType<typeof createExecutor>>,
  type: DbEngineType,
): Promise<string | undefined> {
  if (type === "mongodb") {
    const result = await executor.query<{ version?: string }>(JSON.stringify({ op: "buildInfo" }));
    return result[0]?.version;
  }
  const result = await executor.query<Record<string, unknown>>(
    type === "sqlite" ? "SELECT sqlite_version() AS version" : "SELECT version() AS version",
  );
  const value = result[0]?.version;
  return value == null ? undefined : String(value);
}

export async function testConnectionInput(
  input: TestConnectionInput,
): Promise<TestResult & { code?: string; serverVersion?: string }> {
  let password = input.password;
  if (input.id && !password)
    password = await decrypt(JSON.parse((await findOrThrow(input.id)).encryptedCredentials));
  const encryptedCredentials = JSON.stringify(await encrypt(password));
  return testConnectionConfig({
    type: input.type,
    host: input.host,
    port: input.port,
    databaseName: input.databaseName,
    username: input.username,
    encryptedCredentials,
    ssl: input.ssl,
  });
}
