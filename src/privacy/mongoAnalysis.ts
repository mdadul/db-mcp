import { isMaskingAction, type PrivacyPolicy } from "./policy.ts";
import { EMPTY_ANALYSIS, hiddenTableFailure, type QueryAnalysis } from "./queryAnalysis.ts";
import { decideColumn, strongest, tableMatches } from "./rules.ts";

// MongoDB: field paths referenced by filter and sort. The query is a JSON DSL, not SQL.

type DslNode = Record<string, unknown>;

function isDslNode(value: unknown): value is DslNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectMongoPaths(value: unknown, prefix: string | null, paths: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectMongoPaths(item, prefix, paths);
    return;
  }
  if (typeof value === "string" && value.startsWith("$") && !value.startsWith("$$")) {
    // Aggregation-style field reference inside $expr: "$profile.email"
    paths.add(value.slice(1));
    return;
  }
  if (!isDslNode(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key.startsWith("$")) {
      collectMongoPaths(child, prefix, paths);
    } else {
      const path = prefix ? `${prefix}.${key}` : key;
      paths.add(path);
      collectMongoPaths(child, path, paths);
    }
  }
}

/** Rejects MongoDB filters and sorts that test or order by blocked fields. */
export function analyzeMongoQuery(query: string, policy: PrivacyPolicy): QueryAnalysis {
  let dsl: DslNode;
  try {
    const parsed = JSON.parse(query) as unknown;
    if (!isDslNode(parsed)) return EMPTY_ANALYSIS;
    dsl = parsed;
  } catch {
    return EMPTY_ANALYSIS;
  }
  const collection = typeof dsl.collection === "string" ? dsl.collection : "";
  if (policy.hiddenTables.some((table) => tableMatches(table, collection)))
    return hiddenTableFailure();
  const paths = new Set<string>();
  collectMongoPaths(dsl.filter, null, paths);
  collectMongoPaths(dsl.sort, null, paths);
  const decisionsForPath = (path: string) => {
    const direct = decideColumn(policy, [collection], path);
    if (direct.reason === "rule" && direct.action === "allow") return direct;
    const decisions = [direct];
    // A dotted path is also checked by its last key, so profile.password is caught.
    const lastKey = path.slice(path.lastIndexOf(".") + 1);
    if (lastKey !== path) decisions.push(decideColumn(policy, [collection], lastKey));
    return strongest(decisions);
  };
  const blocked = [...paths].filter((path) => decisionsForPath(path).action === "block");
  if (blocked.length > 0) {
    return {
      ok: false,
      error: `The query filters or sorts on blocked field(s) ${blocked.map((p) => `"${p}"`).join(", ")}. The global privacy policy does not let AI clients use them.`,
      hint: "Remove these fields from filter and sort. If access is needed, ask the user to change the field rule in DB MCP.",
    };
  }
  const restricted = policy.restrictMaskedColumns
    ? [...paths].filter((path) => isMaskingAction(decisionsForPath(path).action))
    : [];
  if (restricted.length > 0) {
    return {
      ok: false,
      error: `The query filters or sorts on masked or hashed field(s) ${restricted.map((path) => `"${path}"`).join(", ")}. AI clients may read masked or hashed fields, but may not filter or sort on them.`,
      hint: 'Remove these fields from filter and sort, or turn off "Restrict masked columns" in DB MCP if needed.',
    };
  }
  return EMPTY_ANALYSIS;
}
