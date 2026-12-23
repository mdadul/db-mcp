import type { ColumnDecision } from "./rules.ts";

/** Result of analyzing one query. A failure is returned to the client instead of running the query. */
export type QueryAnalysis =
  | {
      ok: true;
      /** False when the dialect parser could not read the query (allowed outside Strict). */
      parsed: boolean;
      /** Decision per output position of the top-level SELECT; null when `*` makes positions unknown. */
      positional: ColumnDecision[] | null;
      /** Output names (aliases or column names) computed from sensitive columns anywhere in the query. */
      derived: Map<string, ColumnDecision>;
      /** Base tables referenced anywhere in the query. */
      tables: string[];
    }
  | { ok: false; error: string; hint: string };

export const EMPTY_ANALYSIS: QueryAnalysis = {
  ok: true,
  parsed: false,
  positional: null,
  derived: new Map(),
  tables: [],
};

const HIDDEN_TABLE_ERROR = "The query references a table that is not available to AI clients.";
const HIDDEN_TABLE_HINT = "Use get_database_schema to list the tables you can query.";

export function hiddenTableFailure(): QueryAnalysis {
  return { ok: false, error: HIDDEN_TABLE_ERROR, hint: HIDDEN_TABLE_HINT };
}
