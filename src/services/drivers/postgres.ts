import postgres from "postgres";

import { decrypt } from "../credentials.ts";
import type { EncryptedPayload } from "../credentials.ts";
import type {
  DbConfig,
  DbExecutor,
  DetailedQueryOptions,
  DetailedResult,
  ResultField,
} from "./executor.ts";
import { describeDriverError } from "./executor.ts";

export async function createPostgresExecutor(config: DbConfig): Promise<DbExecutor> {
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
    async query<T = Record<string, unknown>>(sqlString: string, params?: unknown[]): Promise<T[]> {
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
