import type { DbEngineType } from "@server/domain/dbEngine.ts";

/** Logs a driver failure without its row data, then rethrows it with the driver's code and message. */
export function rethrowDriverError(label: string, err: unknown): never {
  const { code, message } = describeDriverError(err);
  console.error(`[DB] ${label} error [${code}]`);
  throw new Error(`[${code}] ${message}`, { cause: err });
}

/** Reads a driver error's code and message without assuming its shape. */
export function describeDriverError(err: unknown): { code: string; message: string } {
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
