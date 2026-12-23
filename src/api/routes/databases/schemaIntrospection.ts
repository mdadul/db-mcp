import { NotFoundError } from "@server/errors.ts";
import { quoteIdentifier } from "@server/query/identifiers.ts";

import { getEnabledExecutor, safeNumber } from "./shared.ts";
import type { DbEngineType, SchemaTree, TableStructure } from "./types.ts";

type MetadataRow = Record<string, unknown>;

export async function getDatabaseSchemaApi(id: string, filter?: string): Promise<SchemaTree> {
  const { row, executor } = await getEnabledExecutor(id);
  let schemas: SchemaTree["schemas"];
  switch (row.type as DbEngineType) {
    case "sqlite": {
      const tables = await executor.query<MetadataRow>(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
      schemas = [
        {
          name: "main",
          tables: tables.map((table) => ({
            name: String(table.name),
            type: table.type === "view" ? ("view" as const) : ("table" as const),
            rowEstimate: null,
          })),
        },
      ];
      break;
    }
    case "mysql": {
      const tables = await executor.query<MetadataRow>(
        "SELECT TABLE_NAME AS table_name, TABLE_TYPE AS table_type, TABLE_ROWS AS row_estimate FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
        [row.databaseName],
      );
      schemas = [
        {
          name: row.databaseName,
          tables: tables.map((table) => ({
            name: String(table.table_name),
            type:
              String(table.table_type).toUpperCase() === "VIEW"
                ? ("view" as const)
                : ("table" as const),
            rowEstimate: safeNumber(table.row_estimate),
          })),
        },
      ];
      break;
    }
    case "mongodb": {
      const collections = await executor.query<MetadataRow>(
        JSON.stringify({ op: "listCollections" }),
      );
      schemas = [
        {
          name: row.databaseName,
          tables: collections.map((collection) => ({
            name: String(collection.table_name),
            type: "collection" as const,
            rowEstimate: safeNumber(collection.row_estimate),
          })),
        },
      ];
      break;
    }
    case "redshift": {
      const tables = await executor.query<MetadataRow>(
        "SELECT t.table_schema AS schema_name, t.table_name, CASE WHEN t.table_type = 'VIEW' THEN 'view' ELSE 'table' END AS table_type, i.tbl_rows AS row_estimate FROM information_schema.tables t LEFT JOIN SVV_TABLE_INFO i ON i.schema = t.table_schema AND i.\"table\" = t.table_name WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND t.table_type IN ('BASE TABLE', 'VIEW') ORDER BY t.table_schema, t.table_name",
      );
      schemas = groupSchemaTables(tables);
      break;
    }
    case "postgresql": {
      const tables = await executor.query<MetadataRow>(
        "SELECT n.nspname AS schema_name, c.relname AS table_name, CASE WHEN c.relkind IN ('v','m') THEN 'view' ELSE 'table' END AS table_type, c.reltuples AS row_estimate FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') ORDER BY n.nspname, c.relname",
      );
      schemas = groupSchemaTables(tables);
      break;
    }
    default: {
      const exhaustive: never = row.type as never;
      throw new Error(`Unsupported database engine: ${exhaustive}`);
    }
  }
  if (filter) {
    const needle = filter.toLocaleLowerCase();
    schemas = schemas
      .map((schema) => ({
        ...schema,
        tables: schema.tables.filter((table) => table.name.toLocaleLowerCase().includes(needle)),
      }))
      .filter((schema) => schema.tables.length > 0);
  }
  return { engine: row.type as DbEngineType, schemas };
}

function groupSchemaTables(rows: MetadataRow[]): SchemaTree["schemas"] {
  const grouped = new Map<string, SchemaTree["schemas"][number]["tables"]>();
  for (const row of rows) {
    const schema = String(row.schema_name);
    const tables = grouped.get(schema) ?? [];
    tables.push({
      name: String(row.table_name),
      type: String(row.table_type).toLowerCase() === "view" ? "view" : "table",
      rowEstimate: safeNumber(row.row_estimate),
    });
    grouped.set(schema, tables);
  }
  return [...grouped].map(([name, tables]) => ({ name, tables }));
}

export async function getTableSchemaApi(
  id: string,
  tableName: string,
  requestedSchema?: string,
): Promise<TableStructure> {
  const { row, executor } = await getEnabledExecutor(id);
  const engine = row.type as DbEngineType;
  const tree = await getDatabaseSchemaApi(id);
  const foundSchema = tree.schemas.find(
    (candidate) =>
      (!requestedSchema || candidate.name === requestedSchema) &&
      candidate.tables.some((table) => table.name === tableName),
  );
  const tableMeta = foundSchema?.tables.find((table) => table.name === tableName);
  if (!foundSchema || !tableMeta)
    throw new NotFoundError(
      "Table",
      tableName,
      "Choose a table from the database schema endpoint and verify the schema parameter.",
    );
  const schema = requestedSchema ?? foundSchema.name;
  if (engine === "mongodb") {
    const docs = await executor.query<Record<string, unknown>>(
      JSON.stringify({ op: "sampleWorkbench", collection: tableName, limit: 50 }),
    );
    const types = new Map<string, Set<string>>();
    for (const doc of docs)
      for (const [name, value] of Object.entries(doc)) {
        const type =
          value === null
            ? "null"
            : Array.isArray(value)
              ? "array"
              : value instanceof Date
                ? "date"
                : typeof value === "object"
                  ? (value?.constructor?.name ?? "object")
                  : typeof value;
        const set = types.get(name) ?? new Set<string>();
        set.add(type);
        types.set(name, set);
      }
    const rawIndexes = await executor.query<MetadataRow>(
      JSON.stringify({ op: "listIndexes", collection: tableName }),
    );
    return {
      schema,
      name: tableName,
      type: "collection",
      rowEstimate: tableMeta.rowEstimate,
      columns: [...types].map(([name, values]) => ({
        name,
        dataType: [...values].join(" | "),
        nullable: values.has("null"),
        default: null,
        isPrimaryKey: name === "_id",
        comment: null,
      })),
      indexes: rawIndexes.map((index) => ({
        name: String(index.index_name),
        columns: String(index.column_name).split(", ").filter(Boolean),
        unique: Boolean(index.is_unique),
        primary: Boolean(index.is_primary),
      })),
      foreignKeys: [],
    };
  }

  let columns: MetadataRow[] = [];
  let indexes: MetadataRow[] = [];
  let foreignKeys: MetadataRow[] = [];
  if (engine === "sqlite") {
    const [cols, idx, fk] = await Promise.all([
      executor.query<MetadataRow>(
        `PRAGMA ${quoteIdentifier(schema, engine)}.table_info(${quoteIdentifier(tableName, engine)})`,
      ),
      executor.query<MetadataRow>(
        `PRAGMA ${quoteIdentifier(schema, engine)}.index_list(${quoteIdentifier(tableName, engine)})`,
      ),
      executor.query<MetadataRow>(
        `PRAGMA ${quoteIdentifier(schema, engine)}.foreign_key_list(${quoteIdentifier(tableName, engine)})`,
      ),
    ]);
    columns = cols.map((column) => ({
      name: column.name,
      data_type: column.type || "TEXT",
      nullable: !column.notnull && !column.pk,
      column_default: column.dflt_value ?? null,
      is_primary_key: Boolean(column.pk),
      comment: null,
    }));
    indexes = await Promise.all(
      idx.map(async (index) => {
        const indexColumns = await executor.query<MetadataRow>(
          `PRAGMA ${quoteIdentifier(schema, engine)}.index_info(${quoteIdentifier(String(index.name), engine)})`,
        );
        return {
          name: index.name,
          columns: indexColumns.map((item) => item.name),
          unique: Boolean(index.unique),
          primary: index.origin === "pk",
        };
      }),
    );
    foreignKeys = fk.map((item) => ({
      name: `fk_${String(item.id)}`,
      columns: [item.from],
      ref_schema: schema,
      ref_table: item.table,
      ref_columns: [item.to],
    }));
  } else if (engine === "mysql") {
    [columns, indexes, foreignKeys] = await Promise.all([
      executor.query<MetadataRow>(
        "SELECT c.COLUMN_NAME AS name, c.COLUMN_TYPE AS data_type, c.IS_NULLABLE AS nullable, c.COLUMN_DEFAULT AS column_default, c.COLUMN_KEY AS column_key, c.COLUMN_COMMENT AS comment FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ? ORDER BY c.ORDINAL_POSITION",
        [schema, tableName],
      ),
      executor.query<MetadataRow>(
        "SELECT INDEX_NAME AS name, COLUMN_NAME AS column_name, NON_UNIQUE AS non_unique FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        [schema, tableName],
      ),
      executor.query<MetadataRow>(
        "SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS column_name, REFERENCED_TABLE_SCHEMA AS ref_schema, REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
        [schema, tableName],
      ),
    ]);
  } else if (engine === "redshift") {
    [columns, indexes] = await Promise.all([
      executor.query<MetadataRow>(
        "SELECT column_name AS name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position",
        [schema, tableName],
      ),
      executor.query<MetadataRow>(
        'SELECT sortkey1 AS name, sortkey1 AS column_name, false AS is_unique, false AS is_primary FROM SVV_TABLE_INFO WHERE schema=$1 AND "table"=$2 AND sortkey1 IS NOT NULL',
        [schema, tableName],
      ),
    ]);
  } else {
    [columns, indexes, foreignKeys] = await Promise.all([
      executor.query<MetadataRow>(
        "SELECT c.column_name AS name, c.data_type, c.is_nullable, c.column_default, c.is_identity, pgd.description AS comment, EXISTS (SELECT 1 FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name=kcu.constraint_name AND tc.table_schema=kcu.table_schema WHERE tc.constraint_type='PRIMARY KEY' AND kcu.table_schema=c.table_schema AND kcu.table_name=c.table_name AND kcu.column_name=c.column_name) AS is_primary_key FROM information_schema.columns c LEFT JOIN pg_catalog.pg_statio_all_tables st ON st.schemaname=c.table_schema AND st.relname=c.table_name LEFT JOIN pg_catalog.pg_description pgd ON pgd.objoid=st.relid AND pgd.objsubid=c.ordinal_position WHERE c.table_schema=$1 AND c.table_name=$2 ORDER BY c.ordinal_position",
        [schema, tableName],
      ),
      executor.query<MetadataRow>(
        "SELECT i.relname AS name, array_agg(a.attname ORDER BY x.ordinality) AS columns, ix.indisunique AS unique, ix.indisprimary AS primary FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_index ix ON t.oid=ix.indrelid JOIN pg_class i ON i.oid=ix.indexrelid JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS x(attnum, ordinality) ON true JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=x.attnum WHERE n.nspname=$1 AND t.relname=$2 GROUP BY i.relname, ix.indisunique, ix.indisprimary ORDER BY i.relname",
        [schema, tableName],
      ),
      executor.query<MetadataRow>(
        "SELECT tc.constraint_name AS name, array_agg(kcu.column_name ORDER BY kcu.ordinal_position) AS columns, ccu.table_schema AS ref_schema, ccu.table_name AS ref_table, array_agg(ccu.column_name ORDER BY kcu.ordinal_position) AS ref_columns FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name=kcu.constraint_name AND tc.constraint_schema=kcu.constraint_schema JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name=tc.constraint_name AND ccu.constraint_schema=tc.constraint_schema WHERE tc.constraint_type='FOREIGN KEY' AND tc.table_schema=$1 AND tc.table_name=$2 GROUP BY tc.constraint_name, ccu.table_schema, ccu.table_name",
        [schema, tableName],
      ),
    ]);
  }
  return {
    schema,
    name: tableName,
    type: tableMeta.type,
    rowEstimate: tableMeta.rowEstimate,
    columns: columns.map((column) => ({
      name: String(column.name ?? column.column_name),
      dataType: String(column.data_type ?? "unknown"),
      nullable:
        typeof column.nullable === "boolean"
          ? column.nullable
          : String(column.is_nullable ?? column.nullable).toUpperCase() === "YES",
      default: column.column_default == null ? null : String(column.column_default),
      isPrimaryKey: Boolean(column.is_primary_key ?? column.column_key === "PRI"),
      comment: column.comment == null ? null : String(column.comment),
    })),
    indexes: groupMetadata(indexes, "name", "column_name", (items) => ({
      unique:
        engine === "mysql"
          ? Number(items[0]?.non_unique) === 0
          : Boolean(items[0]?.unique ?? items[0]?.is_unique),
      primary:
        engine === "mysql"
          ? items[0]?.name === "PRIMARY"
          : Boolean(items[0]?.primary ?? items[0]?.is_primary),
    })),
    foreignKeys: groupForeignKeys(foreignKeys),
  };
}

/** A column list the catalog query already aggregated (e.g. `array_agg`), or null. */
function aggregatedList(value: unknown): string[] | null {
  return Array.isArray(value) ? (value as string[]) : null;
}

function groupMetadata(
  rows: MetadataRow[],
  nameKey: string,
  columnKey: string,
  flags: (items: MetadataRow[]) => { unique: boolean; primary: boolean },
): TableStructure["indexes"] {
  const grouped = new Map<string, MetadataRow[]>();
  for (const row of rows) {
    const name = String(row[nameKey]);
    grouped.set(name, [...(grouped.get(name) ?? []), row]);
  }
  return [...grouped].map(([name, items]) => {
    const { unique, primary } = flags(items);
    return {
      name,
      columns: aggregatedList(items[0]?.columns) ?? items.map((item) => String(item[columnKey])),
      unique,
      primary,
    };
  });
}

function groupForeignKeys(rows: MetadataRow[]): TableStructure["foreignKeys"] {
  const grouped = new Map<string, MetadataRow[]>();
  for (const row of rows) {
    const name = String(row.name ?? row.constraint_name ?? `fk_${row.id ?? "unknown"}`);
    grouped.set(name, [...(grouped.get(name) ?? []), row]);
  }
  return [...grouped].map(([name, items]) => ({
    name,
    columns:
      aggregatedList(items[0]?.columns) ??
      items.map((item) => String(item.column_name ?? item.from)),
    refSchema: items[0]?.ref_schema == null ? null : String(items[0].ref_schema),
    refTable: String(items[0]?.ref_table ?? items[0]?.foreign_table ?? items[0]?.table ?? ""),
    refColumns:
      aggregatedList(items[0]?.ref_columns) ??
      items.map((item) => String(item.ref_column ?? item.foreign_column ?? item.to)),
  }));
}
