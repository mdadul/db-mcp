import { MongoClient } from "mongodb";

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

function fieldsFromDocuments(collection: string, docs: Record<string, unknown>[]): ResultField[] {
  const names = new Set<string>();
  for (const doc of docs) for (const key of Object.keys(doc)) names.add(key);
  return [...names].map((name) => ({ name, table: collection, column: name }));
}

/** Documents read to show a sample of a collection. */
const SAMPLE_DOCUMENT_LIMIT = 50;
/** Sample size in the query workbench, which never returns more than this. */
const WORKBENCH_SAMPLE_LIMIT = 50;
/** A 50-row browse page plus one extra row, so the caller can tell whether more rows exist. */
const BROWSE_DEFAULT_LIMIT = 51;
/** The largest browse request, the 500-row page limit plus the same extra row. */
const BROWSE_MAX_LIMIT = 501;
/** Row limit for a query that does not set one. */
const QUERY_DEFAULT_LIMIT = 100;

export async function createMongoExecutor(config: DbConfig): Promise<DbExecutor> {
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
          .limit(dsl.limit ?? SAMPLE_DOCUMENT_LIMIT)
          .toArray();
        return docs.map((doc) => JSON.parse(JSON.stringify(doc))) as T[];
      }

      if (dsl.op === "sampleWorkbench") {
        return (await targetCollection()
          .find({})
          .sort({ _id: -1 })
          .limit(Math.min(dsl.limit ?? WORKBENCH_SAMPLE_LIMIT, WORKBENCH_SAMPLE_LIMIT))
          .toArray()) as unknown as T[];
      }

      if (dsl.op === "browse") {
        const cursor = targetCollection()
          .find({})
          .skip(Number((dsl as { offset?: number }).offset ?? 0))
          .limit(Math.min(Number(dsl.limit ?? BROWSE_DEFAULT_LIMIT), BROWSE_MAX_LIMIT));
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
        .limit(dsl.limit ?? QUERY_DEFAULT_LIMIT);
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
        collection = String((JSON.parse(sqlString) as { collection?: unknown }).collection ?? "");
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
