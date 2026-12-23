import type { DbEngineType } from "@server/domain/dbEngine.ts";
import { LIMIT_BOUNDS } from "@server/privacy/constants.ts";

// INTO catches write-capable SELECTs: PostgreSQL/Redshift `SELECT ... INTO new_table`
// and MySQL `SELECT ... INTO OUTFILE/DUMPFILE/@var`. Like the other keywords it is
// matched anywhere, so a literal such as 'log into' is also rejected: the check
// errs on the side of blocking. A read-only database user remains required,
// because a pattern check cannot see side-effecting functions. REPLACE is matched only as
// REPLACE INTO, because REPLACE(...) is an ordinary string function.
const WRITE_PATTERN =
  /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|MERGE|CALL|EXEC|GRANT|REVOKE|LOCK|UNLOCK|SET|LOAD|INTO|COPY|VACUUM|REINDEX)\b|\bREPLACE\s+INTO\b/i;

const READ_PATTERN = /^\s*(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH)\b/i;

/** Statements that return rows, so a LIMIT can cap them. */
export const ROW_RETURNING_STATEMENT = /^\s*(SELECT|WITH)\b/i;
export const QUERY_TIMEOUT_MS = LIMIT_BOUNDS.timeoutMs.default;
export const DEFAULT_ROW_LIMIT = 100;

/** Engines that take SQL text. MongoDB queries are a JSON DSL and never reach the SQL helpers. */
export type SqlEngine = Exclude<DbEngineType, "mongodb">;

const MONGO_ALLOWED_KEYS = new Set(["collection", "filter", "projection", "sort", "limit"]);
// Operators that execute arbitrary code or write/export data — never allowed in a read-only DSL
const MONGO_UNSAFE_OPERATORS = /\$where|\$function|\$accumulator|\$out|\$merge/i;

export function assertReadOnly(query: string, dbType: DbEngineType = "postgresql"): void {
  if (dbType === "mongodb") {
    assertMongoReadOnly(query);
    return;
  }

  // Block multi-statement queries — a leading SELECT cannot excuse a trailing DROP
  const statements = query
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (statements.length > 1) {
    throw new Error("Multi-statement queries are not allowed. Send one statement at a time.");
  }
  if (!READ_PATTERN.test(query) || WRITE_PATTERN.test(query)) {
    throw new Error("Only read-only queries are allowed (SELECT, SHOW, DESCRIBE, EXPLAIN).");
  }
}

/**
 * MongoDB has no SQL text to pattern-match, so queries are a JSON DSL:
 * {"collection": "orders", "filter": {}, "projection": {}, "sort": {}, "limit": 20}
 * Only a whitelisted shape reaches find() — no aggregate/code-executing operators.
 */
function assertMongoReadOnly(query: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(query);
  } catch {
    throw new Error(
      'MongoDB queries must be a JSON object, e.g. {"collection":"orders","filter":{}}. Shell/JS syntax is not supported.',
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("MongoDB query must be a JSON object.");
  }
  const dsl = parsed as Record<string, unknown>;

  if (typeof dsl.collection !== "string" || !dsl.collection.trim()) {
    throw new Error('MongoDB query requires a "collection" string field.');
  }

  for (const key of Object.keys(dsl)) {
    if (!MONGO_ALLOWED_KEYS.has(key)) {
      throw new Error(
        `Unsupported field "${key}" in MongoDB query. Allowed fields: ${[...MONGO_ALLOWED_KEYS].join(", ")}.`,
      );
    }
  }

  const serialized = JSON.stringify({
    filter: dsl.filter,
    projection: dsl.projection,
    sort: dsl.sort,
  });
  if (MONGO_UNSAFE_OPERATORS.test(serialized)) {
    throw new Error(
      "Operators that execute code or write/export data ($where, $function, $accumulator, $out, $merge) are not allowed.",
    );
  }
}

/**
 * Returns the SQL with string literals, quoted identifiers, comments and anything inside
 * parentheses replaced by spaces. The length is unchanged, so indexes match the original text.
 * Only top-level keywords such as LIMIT remain visible.
 */
export function maskNonCode(query: string, dbType: SqlEngine = "postgresql"): string {
  // MySQL treats backslash as an escape inside string literals; other engines do not.
  const backslashEscapes = dbType === "mysql";
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < query.length) {
    const ch = query.charAt(i);
    const next = query[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = closingQuoteEnd(query, i, backslashEscapes);
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (ch === "-" && next === "-") {
      const newline = query.indexOf("\n", i);
      const end = newline === -1 ? query.length : newline;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = query.indexOf("*/", i + 2);
      const end = close === -1 ? query.length : close + 2;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      out += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      out += ch;
    } else {
      out += depth > 0 ? " " : ch;
    }
    i += 1;
  }
  return out;
}

/** Index just past the quote that closes the literal starting at `start`. */
export function closingQuoteEnd(query: string, start: number, backslashEscapes: boolean): number {
  const quote = query[start];
  let j = start + 1;
  while (j < query.length) {
    const ch = query[j];
    if (backslashEscapes && ch === "\\" && quote !== "`") {
      j += 2;
      continue;
    }
    if (ch === quote) {
      // A doubled quote is an escaped quote inside the literal.
      if (query[j + 1] === quote) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return query.length;
}

const TOP_LEVEL_LIMIT = /\bLIMIT\b/gi;
const FETCH_FIRST = /\bFETCH\s+(FIRST|NEXT)\b/i;
const LIMIT_CLAUSE = /^LIMIT\s+(?:(\d+)\s*,\s*(\d+)|(ALL|\d+)(?:\s+OFFSET\s+(\d+))?)\s*$/i;

/** A statement without trailing semicolons, and where its top-level LIMIT keyword sits. */
interface LimitScan {
  statement: string;
  /** Number of top-level LIMIT keywords. Subquery and literal LIMITs do not count. */
  limitCount: number;
  /** Index of the top-level LIMIT keyword in `statement`; -1 when there is none. */
  limitStart: number;
  hasFetchFirst: boolean;
}

function scanLimit(query: string, dbType: SqlEngine): LimitScan {
  const statement = query.trim().replace(/;+$/, "").trimEnd();
  const masked = maskNonCode(statement, dbType);
  const limits = [...masked.matchAll(TOP_LEVEL_LIMIT)];
  return {
    statement,
    limitCount: limits.length,
    limitStart: limits[0]?.index ?? -1,
    hasFetchFirst: FETCH_FIRST.test(masked),
  };
}

/** Matches the LIMIT clause that starts at `start`, or returns null when its form is unsupported. */
function matchLimitClause(statement: string, start: number): RegExpExecArray | null {
  return LIMIT_CLAUSE.exec(statement.slice(start).trim());
}

/** Rewrites the LIMIT clause at `start` so it returns at most `cap` rows. Keeps any OFFSET. */
function capLimitClause(statement: string, start: number, cap: number): string {
  const match = matchLimitClause(statement, start);
  if (!match) {
    throw new Error(
      "Unsupported LIMIT clause. Use LIMIT <number> or LIMIT <number> OFFSET <number>.",
    );
  }
  const head = statement.slice(0, start);
  if (match[1] !== undefined) {
    // MySQL form: LIMIT <offset>, <count>
    return `${head}LIMIT ${match[1]}, ${Math.min(Number(match[2]), cap)}`;
  }
  const count = String(match[3]).toUpperCase() === "ALL" ? cap : Math.min(Number(match[3]), cap);
  const offset = match[4] !== undefined ? ` OFFSET ${match[4]}` : "";
  return `${head}LIMIT ${count}${offset}`;
}

/**
 * Caps the rows a SELECT or WITH query can return, so the database stops at `cap`.
 * Unlike injectLimit, it only changes the top-level LIMIT clause, so subquery LIMITs and
 * literals cannot hide an uncapped outer query. Throws if the LIMIT form cannot be capped.
 */
export function capRowCount(query: string, cap: number, dbType: SqlEngine = "postgresql"): string {
  const scan = scanLimit(query, dbType);
  if (scan.hasFetchFirst) {
    throw new Error("FETCH FIRST is not supported. Use LIMIT <number> instead.");
  }
  if (scan.limitCount > 1) {
    throw new Error("Only one top-level LIMIT clause is allowed.");
  }

  const result =
    scan.limitCount === 0
      ? // A newline keeps a trailing -- comment from swallowing the appended clause.
        `${scan.statement}\nLIMIT ${cap}`
      : capLimitClause(scan.statement, scan.limitStart, cap);

  // Defence in depth: the rewritten statement must have exactly one top-level LIMIT.
  if (scanLimit(result, dbType).limitCount !== 1) {
    throw new Error("Could not apply a single row limit to this query.");
  }
  return result;
}

/**
 * Append a LIMIT clause to SELECT queries that do not already have one.
 * Leaves EXPLAIN / SHOW / DESCRIBE unchanged. For MongoDB, fills in a
 * default "limit" field in the JSON DSL if the caller didn't set one.
 */
export function injectLimit(
  query: string,
  limit: number = DEFAULT_ROW_LIMIT,
  dbType: DbEngineType = "postgresql",
): string {
  if (dbType === "mongodb") {
    const dsl = JSON.parse(query) as Record<string, unknown>;
    if (typeof dsl.limit !== "number") dsl.limit = limit;
    return JSON.stringify(dsl);
  }

  const trimmed = query.trimEnd().replace(/;$/, "");
  if (/\bLIMIT\b/i.test(trimmed)) return trimmed;
  // WITH ... SELECT is a row-returning query too; without a LIMIT a large CTE
  // result is fetched in full before rows are capped.
  if (ROW_RETURNING_STATEMENT.test(trimmed)) return `${trimmed} LIMIT ${limit}`;
  return trimmed;
}

/**
 * Builds a COUNT(*) over the query's full result, with its top-level LIMIT removed. Returns null
 * when the query has no single top-level LIMIT form that can be removed safely.
 */
export function totalCountQuery(query: string, dbType: SqlEngine = "postgresql"): string | null {
  const scan = scanLimit(query, dbType);
  if (scan.hasFetchFirst || scan.limitCount > 1) return null;

  let inner = scan.statement;
  if (scan.limitCount === 1) {
    if (!matchLimitClause(scan.statement, scan.limitStart)) return null;
    inner = scan.statement.slice(0, scan.limitStart).trimEnd();
  }
  return `SELECT COUNT(*) AS total_rows FROM (\n${inner}\n) AS db_mcp_total`;
}
