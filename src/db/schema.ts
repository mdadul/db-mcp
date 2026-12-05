import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const nowMs = sql`(unixepoch() * 1000)`;

/** Outcome recorded for each query attempt in query_logs.status. */
export const QUERY_LOG_STATUSES = ["success", "error", "timeout", "blocked"] as const;
export type QueryLogStatus = (typeof QUERY_LOG_STATUSES)[number];

export const databaseConnections = sqliteTable("database_connections", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  type: text("type").notNull(), // 'postgresql'
  host: text("host").notNull(),
  port: integer("port").notNull(),
  databaseName: text("database_name").notNull(),
  username: text("username").notNull(),
  /** JSON-serialised EncryptedPayload — never returned to clients */
  encryptedCredentials: text("encrypted_credentials").notNull(),
  ssl: integer("ssl", { mode: "boolean" }).notNull().default(false),
  serviceName: text("service_name"),
  environment: text("environment"),
  folder: text("folder"),
  description: text("description"),
  favourite: integer("favourite", { mode: "boolean" }).notNull().default(false),
  status: text("status").notNull().default("enabled"), // 'enabled' | 'disabled'
  /** Last connection test, persisted so the app can show health without retesting. */
  lastTestedAt: integer("last_tested_at", { mode: "timestamp_ms" }),
  lastTestStatus: text("last_test_status"), // 'reachable' | 'unreachable'
  lastTestMessage: text("last_test_message"),
  lastTestLatencyMs: integer("last_test_latency_ms"),
  serverVersion: text("server_version"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
});

export type DatabaseConnectionRow = typeof databaseConnections.$inferSelect;

/** One policy shared by all database connections. The only valid id is 1. */
export const privacyPolicy = sqliteTable(
  "privacy_policy",
  {
    id: integer("id").primaryKey().default(1),
    mode: text("mode").notNull().default("strict"),
    /** JSON PrivacySettings; null means mode defaults. */
    settings: text("settings"),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
  },
  (table) => [check("privacy_policy_single_row", sql`${table.id} = 1`)],
);

export const toolCalls = sqliteTable("tool_calls", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  tool: text("tool").notNull(), // 'list_databases' | 'get_database_schema' | 'get_table_schema' | 'execute_read_query'
  args: text("args"), // JSON-serialised, credential-redacted tool arguments
  databaseConnectionId: text("database_connection_id"),
  status: text("status").notNull().default("success"), // 'success' | 'error'
  /** AI client name from the MCP initialize request (clientInfo.name). Self-reported. */
  clientName: text("client_name"),
  clientVersion: text("client_version"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
});

export const queryLogs = sqliteTable("query_logs", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  databaseConnectionId: text("database_connection_id")
    .notNull()
    .references(() => databaseConnections.id, { onDelete: "cascade" }),
  toolName: text("tool_name"), // MCP tool name
  queryHash: text("query_hash"), // hash of query for privacy
  query: text("query").notNull(),
  executionTimeMs: integer("execution_time_ms"),
  rowCount: integer("row_count"),
  status: text("status").notNull(), // 'success' | 'error' | 'timeout' | 'blocked'
  error: text("error"),
  source: text("source").notNull().default("mcp"), // 'mcp' | 'app' | 'agent'
  /** Privacy mode applied to an MCP query; null for app queries, which are not filtered. */
  privacyMode: text("privacy_mode"),
  /** JSON PrivacyAuditSummary: column names, actions and counts. Never contains row values. */
  privacySummary: text("privacy_summary"),
  /** AI client name from the MCP initialize request; null for app queries. Self-reported. */
  clientName: text("client_name"),
  clientVersion: text("client_version"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().default(nowMs),
});
