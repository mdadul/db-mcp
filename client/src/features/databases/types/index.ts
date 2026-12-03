export type {
  DatabaseConnection,
  TestResult,
  CreateDatabaseInput,
  UpdateDatabaseInput,
  SetStatusInput,
  StructuredQueryResult,
  QueryLogItem,
  DbEngineType,
  SchemaTree,
  TableStructure,
  BrowseRowsResult,
} from "@server/api/routes/databases/types.ts";
export { DB_ENGINE_TYPES } from "@server/api/routes/databases/types.ts";
export {
  CATEGORY_EXAMPLES,
  CATEGORY_LABELS,
  COLUMN_ACTIONS,
  LIMIT_BOUNDS,
  MAX_COLUMN_RULES,
  MAX_HIDDEN_TABLES,
  MODE_CATEGORY_DEFAULTS,
  PII_CATEGORIES,
  PRIVACY_MODES,
  type ColumnAction,
  type PiiCategory,
  type PrivacyMode,
} from "@server/privacy/constants.ts";
import type { DbEngineType } from "@server/api/routes/databases/types.ts";

// ---------------------------------------------------------------------------
// Engine registry — add new engines here to extend the picker and form logic.
// ---------------------------------------------------------------------------

export interface DbEngineConfig {
  type: DbEngineType;
  label: string;
  badge: string; // shown in the picker card (port or "File")
  hint: string; // examples shown below the label
  defaultPort: number; // 0 = file-based, no port
  requiresNetwork: boolean; // false = SQLite-style file path only
  sslRequired: boolean; // true = SSL forced regardless of toggle
}

const POSTGRESQL_ENGINE: DbEngineConfig = {
  type: "postgresql",
  label: "PostgreSQL",
  badge: "5432",
  hint: "Supabase, Neon, AWS RDS, CockroachDB",
  defaultPort: 5432,
  requiresNetwork: true,
  sslRequired: false,
};

export const DB_ENGINES: DbEngineConfig[] = [
  POSTGRESQL_ENGINE,
  {
    type: "mysql",
    label: "MySQL",
    badge: "3306",
    hint: "PlanetScale, AWS RDS, MariaDB",
    defaultPort: 3306,
    requiresNetwork: true,
    sslRequired: false,
  },
  {
    type: "sqlite",
    label: "SQLite",
    badge: "File",
    hint: "Local file, Turso, libSQL",
    defaultPort: 0,
    requiresNetwork: false,
    sslRequired: false,
  },
  {
    type: "redshift",
    label: "Amazon Redshift",
    badge: "5439",
    hint: "AWS data warehouse",
    defaultPort: 5439,
    requiresNetwork: true,
    sslRequired: true,
  },
  {
    type: "mongodb",
    label: "MongoDB",
    badge: "27017",
    hint: "MongoDB Atlas, self-hosted, DocumentDB",
    defaultPort: 27017,
    requiresNetwork: true,
    sslRequired: false,
  },
];

/** Registry entry for an engine type. An unknown type falls back to PostgreSQL, the form's default engine. */
export function engineConfig(type: DbEngineType): DbEngineConfig {
  return DB_ENGINES.find((engine) => engine.type === type) ?? POSTGRESQL_ENGINE;
}

export interface DatabaseTestResultState {
  id: string;
  success: boolean;
  message: string;
  hint?: string;
  latencyMs?: number;
}

export interface TableMeta {
  table_name: string;
  table_type: string;
}

export interface ColumnMeta {
  column_name: string;
  data_type?: string;
  is_nullable?: string;
}

export interface IndexMeta {
  index_name: string;
}

export interface ForeignKeyMeta {
  column_name: string;
  foreign_table: string;
  foreign_column: string;
}

export interface TableSchema {
  columns: ColumnMeta[];
  indexes: IndexMeta[];
  foreignKeys: ForeignKeyMeta[];
}

export interface SchemaResponse {
  tables: (
    | string
    | { table_name?: string; TABLE_NAME?: string; table_type?: string; TABLE_TYPE?: string }
  )[];
  message?: string;
  error?: string;
}
