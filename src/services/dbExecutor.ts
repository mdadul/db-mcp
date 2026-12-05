import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { deserialize } from "node:v8";

import type { DbEngineType } from "@server/api/routes/databases/types.ts";
import BetterSqlite3 from "better-sqlite3";
import { MongoClient } from "mongodb";
import mysql from "mysql2/promise";
import postgres from "postgres";

import { decrypt } from "./credentials.ts";
import type { EncryptedPayload } from "./credentials.ts";

/** Reads a driver error's code and message without assuming its shape. */
function describeDriverError(err: unknown): { code: string; message: string } {
  const fields =
    typeof err === "object" && err !== null ? (err as { code?: unknown; message?: unknown }) : {};
  return {
    code: fields.code != null ? String(fields.code) : "UNKNOWN",
    message: fields.message != null ? String(fields.message) : String(err),
  };
}

export interface DbConfig {
  type: DbEngineType;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  encryptedCredentials: string;
  ssl: boolean;
}

/**
 * One output column and, when the driver reports it, the base table column it was read from.
 * table/column are null for computed expressions (lower(email), CONCAT(...), aggregates).
 */
export interface ResultField {
  name: string;
  table: string | null;
  column: string | null;
}

export interface DetailedResult<T> {
  rows: T[];
  fields: ResultField[];
}

export interface DetailedQueryOptions {
  /** Server-side execution limit where the engine supports one. */
  timeoutMs?: number;
}

export interface DbExecutor {
  type: DbEngineType;
  query<T = Record<string, unknown>>(sqlString: string, params?: unknown[]): Promise<T[]>;
  /**
   * Runs a read query and also returns per-column origin metadata, used by the privacy engine
   * to apply column rules even when a column is aliased or selected with `*`.
   */
  queryDetailed<T = Record<string, unknown>>(
    sqlString: string,
    options?: DetailedQueryOptions,
  ): Promise<DetailedResult<T>>;
  close(): Promise<void>;
}

const SQLITE_QUERY_WORKER_SOURCE = `
const { createRequire } = require("node:module");
const { readFileSync } = require("node:fs");
const { serialize } = require("node:v8");

try {
  // The query arrives on stdin, not argv, so it is not visible in the process list.
  const workerData = JSON.parse(readFileSync(0, "utf8"));
  const Database = createRequire(workerData.modulePath)(workerData.modulePath);
  const db = new Database(workerData.databasePath, { readonly: true, fileMustExist: true });
  try {
    const statement = db.prepare(workerData.sqlString);
    const rows = statement.all();
    const fields = statement.reader
      ? statement.columns().map((column) => ({
          name: column.name,
          table: column.table,
          column: column.column,
        }))
      : [];
    process.stdout.write(serialize({ rows, fields }));
  } finally {
    db.close();
  }
} catch (error) {
  process.stdout.write(serialize({
    error: {
      code: error && typeof error === "object" && "code" in error ? String(error.code) : "UNKNOWN",
      message: error instanceof Error ? error.message : String(error),
    },
  }));
}
`;

interface SqliteWorkerResult<T> {
  rows: T[];
  fields: ResultField[];
}

/** Execute file-backed AI queries in a child process so a timeout can stop synchronous SQLite work. */
async function querySqliteInChildProcess<T>(
  databasePath: string,
  sqlString: string,
  timeoutMs: number,
): Promise<SqliteWorkerResult<T>> {
  const modulePath = createRequire(import.meta.url).resolve("better-sqlite3");
  const child = spawn(process.execPath, ["-e", SQLITE_QUERY_WORKER_SOURCE], {
    stdio: ["pipe", "pipe", "ignore"],
    // The child only needs to load better-sqlite3. Do not pass ENCRYPTION_KEY or
    // APP_SESSION_TOKEN to it.
    env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "" },
  });
  child.stdin.on("error", () => {
    /* the child was killed before reading its input; the close handler reports it */
  });
  child.stdin.end(JSON.stringify({ databasePath, modulePath, sqlString }));

  const resultPromise = new Promise<SqliteWorkerResult<T>>((resolve, reject) => {
    const output: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code) => {
      if (timedOut) {
        const error = new Error(`Query timed out after ${timeoutMs}ms`);
        error.name = "QueryTimeoutError";
        finish(() => reject(error));
        return;
      }
      if (output.length === 0) {
        finish(() => reject(new Error(`SQLite query process exited with code ${code}`)));
        return;
      }
      try {
        const message = deserialize(Buffer.concat(output)) as
          | SqliteWorkerResult<T>
          | { error: { code: string; message: string } };
        if ("error" in message) {
          const error = new Error(`[${message.error.code}] ${message.error.message}`);
          error.name = "SqliteWorkerError";
          finish(() => reject(error));
          return;
        }
        finish(() => resolve(message));
      } catch (error) {
        finish(() => reject(error));
      }
    });
  });

  return resultPromise;
}

function isInMemorySqliteDatabase(databasePath: string): boolean {
  const normalizedPath = databasePath.trim();
  if (normalizedPath === "" || normalizedPath === ":memory:") return true;
  if (!normalizedPath.startsWith("file:")) return false;
  try {
    const url = new URL(normalizedPath);
    return url.pathname === ":memory:" || url.searchParams.get("mode") === "memory";
  } catch {
    return (
      normalizedPath.includes(":memory:") || /(?:\?|&)mode=memory(?:&|$)/i.test(normalizedPath)
    );
  }
}

function isUnknownMysqlVariableError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const fields = err as { code?: unknown; errno?: unknown };
  return fields.code === "ER_UNKNOWN_SYSTEM_VARIABLE" || Number(fields.errno) === 1193;
}

function fieldsFromDocuments(collection: string, docs: Record<string, unknown>[]): ResultField[] {
  const names = new Set<string>();
  for (const doc of docs) for (const key of Object.keys(doc)) names.add(key);
  return [...names].map((name) => ({ name, table: collection, column: name }));
}

export async function createExecutor(config: DbConfig): Promise<DbExecutor> {
  switch (config.type) {
    case "sqlite": {
      const sqliteDb = new BetterSqlite3(config.databaseName);
      return {
        type: "sqlite",
        async query<T = Record<string, unknown>>(
          sqlString: string,
          params?: unknown[],
        ): Promise<T[]> {
          try {
            const stmt = sqliteDb.prepare(sqlString);
            const rows = params?.length ? stmt.all(...params) : stmt.all();
            return rows as T[];
          } catch (err) {
            const { code, message } = describeDriverError(err);
            console.error(`[DB] SQLite error [${code}]`);
            throw new Error(`[${code}] ${message}`, { cause: err });
          }
        },
        // better-sqlite3 is synchronous, so no timeout can interrupt it from this thread.
        async queryDetailed<T = Record<string, unknown>>(
          sqlString: string,
          options?: DetailedQueryOptions,
        ): Promise<DetailedResult<T>> {
          if (
            options?.timeoutMs &&
            Number.isInteger(options.timeoutMs) &&
            options.timeoutMs > 0 &&
            !isInMemorySqliteDatabase(config.databaseName)
          ) {
            return querySqliteInChildProcess<T>(config.databaseName, sqlString, options.timeoutMs);
          }

          try {
            const stmt = sqliteDb.prepare(sqlString);
            const rows = stmt.all() as T[];
            const fields = stmt.reader
              ? stmt.columns().map((column) => ({
                  name: column.name,
                  table: column.table,
                  column: column.column,
                }))
              : [];
            return { rows, fields };
          } catch (err) {
            const { code, message } = describeDriverError(err);
            console.error(`[DB] SQLite error [${code}]`);
            throw new Error(`[${code}] ${message}`, { cause: err });
          }
        },
        async close(): Promise<void> {
          sqliteDb.close();
        },
      };
    }

    case "mysql": {
      const payload: EncryptedPayload = JSON.parse(config.encryptedCredentials);
      const password = await decrypt(payload);
      const pool = mysql.createPool({
        host: config.host,
        port: config.port,
        database: config.databaseName,
        user: config.username,
        password,
        ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
        connectionLimit: 3,
        connectTimeout: 10000,
        enableKeepAlive: true,
        keepAliveInitialDelay: 0,
        idleTimeout: 60000,
      });
      return {
        type: "mysql",
        async query<T = Record<string, unknown>>(
          sqlString: string,
          params?: unknown[],
        ): Promise<T[]> {
          try {
            const [rows] = await pool.query(sqlString, params);
            return Array.isArray(rows) ? (rows as T[]) : ([rows] as unknown as T[]);
          } catch (err) {
            const { code, message } = describeDriverError(err);
            console.error(`[DB] MySQL error [${code}]`);
            throw new Error(`[${code}] ${message}`, { cause: err });
          }
        },
        async queryDetailed<T = Record<string, unknown>>(
          sqlString: string,
          options?: DetailedQueryOptions,
        ): Promise<DetailedResult<T>> {
          const timeoutMs = options?.timeoutMs;
          const hasTimeout = timeoutMs != null && Number.isInteger(timeoutMs) && timeoutMs > 0;
          const connection = await pool.getConnection();
          let resetVariable: "max_execution_time" | "max_statement_time" | undefined;
          let connectionDestroyed = false;
          try {
            if (hasTimeout) {
              try {
                await connection.query(`SET SESSION MAX_EXECUTION_TIME = ${timeoutMs}`);
                resetVariable = "max_execution_time";
              } catch (err) {
                if (!isUnknownMysqlVariableError(err)) throw err;
                try {
                  const timeoutSeconds = (timeoutMs / 1000).toFixed(3);
                  await connection.query(`SET SESSION max_statement_time = ${timeoutSeconds}`);
                  resetVariable = "max_statement_time";
                } catch {
                  // Engines or account configurations that support neither variable still
                  // get the client-side timeout race in protectedQuery.
                }
              }
            }
            const [rows, fieldPackets] = await connection.query(sqlString);
            const fields = (Array.isArray(fieldPackets) ? fieldPackets : []).map((field) => ({
              name: field.name,
              // orgTable/orgName are empty for computed expressions
              table: field.orgTable || null,
              column: field.orgName || null,
            }));
            return {
              rows: Array.isArray(rows) ? (rows as T[]) : ([rows] as unknown as T[]),
              fields,
            };
          } catch (err) {
            const { code, message } = describeDriverError(err);
            console.error(`[DB] MySQL error [${code}]`);
            throw new Error(`[${code}] ${message}`, { cause: err });
          } finally {
            if (resetVariable) {
              try {
                await connection.query(`SET SESSION ${resetVariable} = 0`);
              } catch {
                // Never return a connection with a session timeout to the pool.
                connection.destroy();
                connectionDestroyed = true;
              }
            }
            if (!connectionDestroyed) connection.release();
          }
        },
        async close(): Promise<void> {
          await pool.end();
        },
      };
    }

    case "mongodb": {
      const payload: EncryptedPayload = JSON.parse(config.encryptedCredentials);
      const password = await decrypt(payload);
      const auth = config.username
        ? `${encodeURIComponent(config.username)}:${encodeURIComponent(password)}@`
        : "";
      const uri = `mongodb://${auth}${config.host}:${config.port}/${config.databaseName}${config.ssl ? "?tls=true" : ""}`;
      const client = new MongoClient(uri, {
        connectTimeoutMS: 10000,
        serverSelectionTimeoutMS: 10000,
      });
      await client.connect();
      const mongoDb = client.db(config.databaseName);

      // sqlString is a JSON DSL. Public queries (via execute_read_query) are limited to
      // {"collection","filter","projection","sort","limit"} by assertReadOnly in src/query/safety.ts.
      // Internal schema-introspection tools additionally use {"op":"listCollections"|"listIndexes"|"sample"},
      // which is never reachable from user-supplied queries since "op" is not an allowed DSL key.
      async function runMongo<T>(sqlString: string, timeoutMs?: number): Promise<T[]> {
        try {
          // testConnection() reuses the generic "SELECT 1" probe across all engines
          if (sqlString.trim().toUpperCase() === "SELECT 1") {
            await mongoDb.command({ ping: 1 });
            return [{ "?column?": 1 } as unknown as T];
          }

          const dsl = JSON.parse(sqlString) as {
            op?:
              | "listCollections"
              | "listIndexes"
              | "sample"
              | "sampleWorkbench"
              | "browse"
              | "buildInfo"
              | "ping";
            collection?: string;
            filter?: Record<string, unknown>;
            projection?: Record<string, unknown>;
            sort?: Record<string, unknown>;
            limit?: number;
          };
          const targetCollection = () => {
            if (!dsl.collection) throw new Error("The MongoDB query does not name a collection");
            return mongoDb.collection(dsl.collection);
          };

          if (dsl.op === "listCollections") {
            const collections = await mongoDb.listCollections({}, { nameOnly: true }).toArray();
            return Promise.all(
              collections.map(async (c) => ({
                table_name: c.name,
                table_type: "collection",
                row_estimate: await mongoDb.collection(c.name).estimatedDocumentCount(),
              })),
            ) as unknown as T[];
          }

          if (dsl.op === "buildInfo") {
            const info = await mongoDb.command({ buildInfo: 1 });
            return [{ version: info.version }] as unknown as T[];
          }

          if (dsl.op === "ping") {
            await mongoDb.command({ ping: 1 });
            return [{ ok: 1 }] as unknown as T[];
          }

          if (dsl.op === "listIndexes") {
            const indexes = await targetCollection().indexes();
            return indexes.map((idx) => ({
              index_name: idx.name,
              column_name: Object.keys(idx.key).join(", "),
              is_unique: Boolean(idx.unique),
              is_primary: idx.name === "_id_",
            })) as unknown as T[];
          }

          if (dsl.op === "sample") {
            const docs = await targetCollection()
              .find({})
              .sort({ _id: -1 })
              .limit(dsl.limit ?? 50)
              .toArray();
            return docs.map((doc) => JSON.parse(JSON.stringify(doc))) as T[];
          }

          if (dsl.op === "sampleWorkbench") {
            return (await targetCollection()
              .find({})
              .sort({ _id: -1 })
              .limit(Math.min(dsl.limit ?? 50, 50))
              .toArray()) as unknown as T[];
          }

          if (dsl.op === "browse") {
            const cursor = targetCollection()
              .find({})
              .skip(Number((dsl as { offset?: number }).offset ?? 0))
              .limit(Math.min(Number(dsl.limit ?? 51), 501));
            if ((dsl as { orderBy?: string }).orderBy) {
              cursor.sort({
                [(dsl as { orderBy: string }).orderBy]:
                  (dsl as { direction?: string }).direction === "desc" ? -1 : 1,
              });
            }
            return (await cursor.toArray()) as unknown as T[];
          }

          const cursor = targetCollection()
            .find(dsl.filter ?? {}, { projection: dsl.projection })
            .limit(dsl.limit ?? 100);
          if (dsl.sort) cursor.sort(dsl.sort as [string, 1 | -1][] | Record<string, 1 | -1>);
          if (timeoutMs && timeoutMs > 0) cursor.maxTimeMS(timeoutMs);

          const docs = await cursor.toArray();
          // Stringify ObjectId/Date so results serialise safely as JSON
          return docs.map((doc) => JSON.parse(JSON.stringify(doc))) as T[];
        } catch (err) {
          const { message } = describeDriverError(err);
          console.error(`[DB] MongoDB error`);
          throw new Error(message, { cause: err });
        }
      }

      return {
        type: "mongodb",
        async query<T = Record<string, unknown>>(sqlString: string): Promise<T[]> {
          return runMongo<T>(sqlString);
        },
        async queryDetailed<T = Record<string, unknown>>(
          sqlString: string,
          options?: DetailedQueryOptions,
        ): Promise<DetailedResult<T>> {
          const rows = await runMongo<T>(sqlString, options?.timeoutMs);
          let collection = "";
          try {
            collection = String(
              (JSON.parse(sqlString) as { collection?: unknown }).collection ?? "",
            );
          } catch {
            /* runMongo already rejected invalid JSON */
          }
          return {
            rows,
            fields: fieldsFromDocuments(collection, rows as Record<string, unknown>[]),
          };
        },
        async close(): Promise<void> {
          await client.close();
        },
      };
    }

    case "redshift":
    case "postgresql":
    default: {
      const payload: EncryptedPayload = JSON.parse(config.encryptedCredentials);
      const password = await decrypt(payload);
      const sql = postgres({
        host: config.host,
        port: config.port,
        database: config.databaseName,
        username: config.username,
        password,
        // Redshift always requires SSL; PostgreSQL respects the user toggle
        ssl: config.type === "redshift" ? "require" : config.ssl ? "require" : false,
        // Redshift lacks pg_type.typarray — skip the driver's type introspection query
        fetch_types: config.type !== "redshift",
        max: 3,
        connect_timeout: 10,
        idle_timeout: 60,
      });

      interface PgColumn {
        name: string;
        table: number;
        number: number;
      }

      /** Resolves RowDescription table OIDs and attribute numbers to table and column names. */
      async function pgFields(columns: PgColumn[]): Promise<ResultField[]> {
        const oids = [
          ...new Set(columns.map((c) => c.table).filter((oid) => Number.isInteger(oid) && oid > 0)),
        ];
        const names = new Map<string, { table: string; column: string }>();
        if (oids.length > 0) {
          try {
            // OIDs are unsigned integers read from the wire protocol, safe to inline.
            const attributes = await sql.unsafe<
              { oid: string; num: number; schema: string; tbl: string; col: string }[]
            >(
              `SELECT c.oid::text AS oid, a.attnum AS num, n.nspname AS schema, c.relname AS tbl, a.attname AS col
               FROM pg_attribute a
               JOIN pg_class c ON c.oid = a.attrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE a.attrelid IN (${oids.join(",")}) AND a.attnum > 0`,
            );
            for (const attribute of attributes) {
              names.set(`${attribute.oid}:${attribute.num}`, {
                table:
                  attribute.schema === "public"
                    ? attribute.tbl
                    : `${attribute.schema}.${attribute.tbl}`,
                column: attribute.col,
              });
            }
          } catch {
            // Origin lookup is best effort: without it the privacy engine falls back to
            // output names and value scanning.
          }
        }
        return columns.map((column) => {
          const origin = names.get(`${column.table}:${column.number}`);
          return {
            name: column.name,
            table: origin?.table ?? null,
            column: origin?.column ?? null,
          };
        });
      }
      return {
        type: config.type as "postgresql" | "redshift",
        async query<T = Record<string, unknown>>(
          sqlString: string,
          params?: unknown[],
        ): Promise<T[]> {
          try {
            if (params && params.length > 0) {
              const result = await sql.unsafe<T[]>(
                sqlString,
                params as NonNullable<Parameters<typeof sql.unsafe>[1]>,
              );
              return Array.from(result);
            }
            const result = await sql.unsafe<T[]>(sqlString);
            return Array.from(result);
          } catch (err) {
            const { code, message } = describeDriverError(err);
            console.error(`[DB] PostgreSQL error [${code}]`);
            throw new Error(`[${code}] ${message}`, { cause: err });
          }
        },
        async queryDetailed<T = Record<string, unknown>>(
          sqlString: string,
          options?: DetailedQueryOptions,
        ): Promise<DetailedResult<T>> {
          const timeoutMs = options?.timeoutMs;
          try {
            let rows: T[];
            let columns: PgColumn[] = [];
            if (config.type === "postgresql") {
              // PostgreSQL: run inside a READ ONLY transaction with a server-side statement_timeout,
              // so a timed-out query is cancelled by the server instead of left running.
              const result = await sql.begin("read only", async (tx) => {
                if (timeoutMs && Number.isInteger(timeoutMs) && timeoutMs > 0) {
                  await tx.unsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
                }
                return tx.unsafe<T[]>(sqlString);
              });
              columns = (result as unknown as { columns?: PgColumn[] }).columns ?? [];
              rows = Array.from(result as Iterable<T>);
            } else if (timeoutMs && Number.isInteger(timeoutMs) && timeoutMs > 0) {
              const reserved = await sql.reserve();
              try {
                await reserved.unsafe(`SET statement_timeout TO ${timeoutMs}`);
                const result = await reserved.unsafe<T[]>(sqlString);
                columns = (result as unknown as { columns?: PgColumn[] }).columns ?? [];
                rows = Array.from(result as Iterable<T>);
              } finally {
                try {
                  await reserved.unsafe("RESET statement_timeout");
                } finally {
                  reserved.release();
                }
              }
            } else {
              const result = await sql.unsafe<T[]>(sqlString);
              columns = (result as unknown as { columns?: PgColumn[] }).columns ?? [];
              rows = Array.from(result as Iterable<T>);
            }
            return { rows, fields: await pgFields(columns) };
          } catch (err) {
            const { code, message } = describeDriverError(err);
            console.error(`[DB] PostgreSQL error [${code}]`);
            throw new Error(`[${code}] ${message}`, { cause: err });
          }
        },
        async close(): Promise<void> {
          await sql.end({ timeout: 5 });
        },
      };
    }
  }
}
