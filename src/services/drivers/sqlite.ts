import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { deserialize } from "node:v8";

import BetterSqlite3 from "better-sqlite3";

import type {
  DbConfig,
  DbExecutor,
  DetailedQueryOptions,
  DetailedResult,
  ResultField,
} from "./executor.ts";
import { rethrowDriverError } from "./executor.ts";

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

export async function createSqliteExecutor(config: DbConfig): Promise<DbExecutor> {
  // A file is opened read-only, so the driver refuses writes even when a statement passes the text
  // check (INSERT ... RETURNING returns rows and would otherwise run). A missing file is an error
  // rather than a new empty database. An in-memory database has nothing to protect.
  const sqliteDb = new BetterSqlite3(
    config.databaseName,
    isInMemorySqliteDatabase(config.databaseName)
      ? undefined
      : { readonly: true, fileMustExist: true },
  );
  return {
    type: "sqlite",
    async query<T = Record<string, unknown>>(sqlString: string, params?: unknown[]): Promise<T[]> {
      try {
        const stmt = sqliteDb.prepare(sqlString);
        const rows = params?.length ? stmt.all(...params) : stmt.all();
        return rows as T[];
      } catch (err) {
        rethrowDriverError("SQLite", err);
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
        rethrowDriverError("SQLite", err);
      }
    },
    async close(): Promise<void> {
      sqliteDb.close();
    },
  };
}
