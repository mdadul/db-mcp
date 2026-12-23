/**
 * The database engines DB MCP supports. Shared by the HTTP routes, the MCP tools, the privacy engine
 * and the drivers, so it lives outside any one of them.
 */
export const DB_ENGINE_TYPES = ["postgresql", "mysql", "sqlite", "redshift", "mongodb"] as const;
export type DbEngineType = (typeof DB_ENGINE_TYPES)[number];

/** Narrows a value read from storage to a supported engine. */
export function isDbEngineType(value: string): value is DbEngineType {
  return (DB_ENGINE_TYPES as readonly string[]).includes(value);
}
