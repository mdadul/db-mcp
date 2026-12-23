import type { DbConfig, DbExecutor } from "./drivers/executor.ts";
import { createMongoExecutor } from "./drivers/mongodb.ts";
import { createMysqlExecutor } from "./drivers/mysql.ts";
import { createPostgresExecutor } from "./drivers/postgres.ts";
import { createSqliteExecutor } from "./drivers/sqlite.ts";

export type {
  DbConfig,
  DbExecutor,
  DetailedQueryOptions,
  DetailedResult,
  ResultField,
} from "./drivers/executor.ts";

export async function createExecutor(config: DbConfig): Promise<DbExecutor> {
  switch (config.type) {
    case "sqlite":
      return createSqliteExecutor(config);
    case "mysql":
      return createMysqlExecutor(config);
    case "mongodb":
      return createMongoExecutor(config);
    case "redshift":
    case "postgresql":
    default:
      return createPostgresExecutor(config);
  }
}
