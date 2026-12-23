import mysql from "mysql2/promise";

import { decrypt } from "../credentials.ts";
import type { EncryptedPayload } from "../credentials.ts";
import type { DbConfig, DbExecutor, DetailedQueryOptions, DetailedResult } from "./executor.ts";
import { describeDriverError } from "./executor.ts";

/** MySQL error number for ER_UNKNOWN_SYSTEM_VARIABLE, raised by probing a variable the server lacks. */
const MYSQL_UNKNOWN_VARIABLE_ERRNO = 1193;

function isUnknownMysqlVariableError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const fields = err as { code?: unknown; errno?: unknown };
  return (
    fields.code === "ER_UNKNOWN_SYSTEM_VARIABLE" ||
    Number(fields.errno) === MYSQL_UNKNOWN_VARIABLE_ERRNO
  );
}

export async function createMysqlExecutor(config: DbConfig): Promise<DbExecutor> {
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
    async query<T = Record<string, unknown>>(sqlString: string, params?: unknown[]): Promise<T[]> {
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
