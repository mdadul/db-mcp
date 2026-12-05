import type { DbEngineType } from "@server/api/routes/databases/types.ts";
import mysqlParser from "node-sql-parser/build/mysql.js";
import postgresParser from "node-sql-parser/build/postgresql.js";
import redshiftParser from "node-sql-parser/build/redshift.js";
import sqliteParser from "node-sql-parser/build/sqlite.js";

import { categoryAction, PII_CATEGORIES, scansValues, type PrivacyPolicy } from "./policy.ts";
import {
  ALLOW,
  decideColumn,
  strongest,
  tableMatches,
  unqualifiedName,
  type ColumnDecision,
} from "./rules.ts";

// ---------------------------------------------------------------------------
// Dialect-aware SQL analysis for the privacy engine.
//
// Output sanitization alone cannot stop inference: `WHERE password_hash LIKE 'a%'` reveals a
// blocked value through row counts without ever returning it. So every column reference in the
// query (SELECT, WHERE, JOIN, GROUP BY, ORDER BY, CTEs, subqueries) is checked against the policy
// before the query runs, and the actions of referenced columns are carried to the output columns
// that are computed from them (lower(email) AS e is still an email).
// ---------------------------------------------------------------------------

interface SqlParser {
  astify(sql: string, options: { database: string }): unknown;
}
type ParserModule = { Parser: new () => SqlParser };

const DIALECTS: Record<
  Exclude<DbEngineType, "mongodb">,
  { module: ParserModule; database: string }
> = {
  postgresql: { module: postgresParser as unknown as ParserModule, database: "PostgresQL" },
  mysql: { module: mysqlParser as unknown as ParserModule, database: "MySQL" },
  sqlite: { module: sqliteParser as unknown as ParserModule, database: "Sqlite" },
  redshift: { module: redshiftParser as unknown as ParserModule, database: "Redshift" },
};

const parsers = new Map<string, SqlParser>();
function parserFor(engine: Exclude<DbEngineType, "mongodb">): {
  parser: SqlParser;
  database: string;
} {
  const dialect = DIALECTS[engine];
  let parser = parsers.get(engine);
  if (!parser) {
    parser = new dialect.module.Parser();
    parsers.set(engine, parser);
  }
  return { parser, database: dialect.database };
}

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

const EMPTY_ANALYSIS: QueryAnalysis = {
  ok: true,
  parsed: false,
  positional: null,
  derived: new Map(),
  tables: [],
};

/** EXPLAIN [ANALYZE] [VERBOSE] [(options)] wraps a query that still reads (and with ANALYZE runs) it. */
const EXPLAIN_PREFIX =
  /^\s*EXPLAIN\b(?:\s*\([^)]*\))?(?:\s+(?:ANALYZE|ANALYSE|VERBOSE|EXTENDED|PARTITIONS|QUERY\s+PLAN|FORMAT\s*=\s*\w+))*\s+/i;
const METADATA_STATEMENT = /^\s*(?:SHOW|DESCRIBE|DESC)\b/i;
const SHOW_TABLES_STATEMENT = /^\s*SHOW\s+(?:FULL\s+)?TABLES\b/i;
const HIDDEN_TABLE_ERROR = "The query references a table that is not available to AI clients.";
const HIDDEN_TABLE_HINT = "Use get_database_schema to list the tables you can query.";

type AstNode = Record<string, unknown>;

interface Scope {
  tables: string[];
  aliases: Map<string, string>;
}

interface ItemContext {
  decisions: ColumnDecision[];
}

/**
 * Where a column reference appears, which decides what a protected column may do there.
 * - restricted: filters, joins, sorts, expressions. Blocked columns are rejected; masked and
 *   hashed columns are rejected when restrictMaskedColumns is on.
 * - direct: a bare reference in GROUP BY, COUNT(col) or the SELECT list of a CTE or subquery.
 *   Masked and hashed columns are allowed; blocked columns are rejected.
 * - output: a bare reference in the SELECT list of the outer query. Its value goes straight to
 *   the result, where the engine masks it, so masked, hashed and blocked columns are all allowed.
 */
type MaskedColumnContext = "restricted" | "direct" | "output";

/**
 * Functions that run SQL passed as a string, dump whole tables or schemas, or read server files.
 * The SQL inside their string arguments is invisible to this analysis, so they would bypass
 * hidden tables and column rules: query_to_xml('select password_hash from users', ...).
 */
const UNSAFE_FUNCTIONS = new Set([
  // PostgreSQL / Redshift: XML export of a query, table, cursor, schema or database
  "query_to_xml",
  "query_to_xmlschema",
  "query_to_xml_and_xmlschema",
  "table_to_xml",
  "table_to_xmlschema",
  "table_to_xml_and_xmlschema",
  "cursor_to_xml",
  "cursor_to_xmlschema",
  "schema_to_xml",
  "schema_to_xmlschema",
  "schema_to_xml_and_xmlschema",
  "database_to_xml",
  "database_to_xmlschema",
  "database_to_xml_and_xmlschema",
  // PostgreSQL: runs its text argument as a query
  "ts_stat",
  // PostgreSQL extensions: remote or loopback query execution
  "dblink",
  "dblink_exec",
  "dblink_open",
  "dblink_fetch",
  "dblink_send_query",
  "dblink_get_result",
  // File and large-object reads
  "pg_read_file",
  "pg_read_binary_file",
  "lo_get",
  "load_file",
  "readfile",
  "load_extension",
]);

function functionName(node: AstNode): string | null {
  const name = node.name;
  if (typeof name === "string") return name.toLowerCase();
  if (isNode(name) && Array.isArray(name.name)) {
    const last = name.name[name.name.length - 1];
    if (isNode(last) && typeof last.value === "string") return last.value.toLowerCase();
  }
  return null;
}

function isMaskedAction(action: string | undefined): boolean {
  return action === "mask" || action === "hash";
}

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function columnName(ref: AstNode): string | null {
  const column = ref.column;
  if (typeof column === "string") return column;
  if (isNode(column) && isNode(column.expr)) {
    const value = column.expr.value;
    return typeof value === "string" ? value : null;
  }
  return null;
}

function isBareColumnRef(node: unknown): boolean {
  return (
    isNode(node) &&
    node.type === "column_ref" &&
    (node.collate === null || node.collate === undefined)
  );
}

function buildScope(select: AstNode): Scope {
  const scope: Scope = { tables: [], aliases: new Map() };
  const from = Array.isArray(select.from) ? select.from : [];
  for (const entry of from) {
    if (!isNode(entry)) continue;
    const alias = typeof entry.as === "string" ? entry.as : null;
    if (typeof entry.table === "string") {
      const qualified =
        typeof entry.db === "string" && entry.db ? `${entry.db}.${entry.table}` : entry.table;
      scope.tables.push(qualified);
      scope.aliases.set(entry.table.toLowerCase(), qualified);
      if (alias) scope.aliases.set(alias.toLowerCase(), qualified);
    } else if (alias) {
      // Derived table (subquery in FROM): its columns are covered by `derived` names.
      scope.aliases.set(alias.toLowerCase(), alias);
    }
  }
  return scope;
}

class Analyzer {
  readonly derived = new Map<string, ColumnDecision>();
  readonly blocked: string[] = [];
  readonly unsafeFunctions: string[] = [];
  readonly restricted: string[] = [];
  readonly wholeRowRefs: string[] = [];
  /** SELECT nodes of the outer query (and its UNION branches), whose bare columns are output. */
  readonly outputSelects = new Set<AstNode>();
  private readonly derivedTables = new Set<string>();
  private readonly cteScopes: Set<string>[] = [];
  private readonly scopes: Scope[] = [];
  private readonly items: ItemContext[] = [];
  private readonly policy: PrivacyPolicy;
  private readonly hiddenTables = new Set<string>();
  private readonly detectWholeRow: boolean;
  private maskedColumnContext: MaskedColumnContext = "restricted";

  // No constructor parameter properties: Node's type stripping does not support them.
  constructor(policy: PrivacyPolicy, detectWholeRow: boolean) {
    this.policy = policy;
    this.detectWholeRow = detectWholeRow;
  }

  private tablesInScope(): string[] {
    return this.scopes.flatMap((scope) => scope.tables);
  }

  private resolveQualifier(qualifier: string): string {
    const key = qualifier.toLowerCase();
    // Inner scopes shadow outer ones, so search from the innermost scope outwards.
    for (const scope of this.scopes.toReversed()) {
      const table = scope.aliases.get(key);
      if (table) return table;
    }
    return qualifier;
  }

  private isTableOrAlias(name: string): boolean {
    const key = name.toLowerCase();
    return this.scopes.some((scope) => scope.aliases.has(key));
  }

  private visitColumnRef(ref: AstNode): void {
    const column = columnName(ref);
    if (!column) return;
    const qualifier = typeof ref.table === "string" && ref.table ? ref.table : null;
    if (column === "*") {
      // to_jsonb(u.*) or row_to_json(u.*) inside an expression returns the whole row as one value.
      if (qualifier && this.detectWholeRow && this.items.length > 0)
        this.wholeRowRefs.push(`${qualifier}.*`);
      return;
    }
    if (!qualifier && this.detectWholeRow && this.isTableOrAlias(column)) {
      this.wholeRowRefs.push(column);
    }
    const resolved = qualifier ? this.resolveQualifier(qualifier) : null;
    const tables = resolved ? [resolved] : this.tablesInScope();
    let decision = decideColumn(this.policy, tables, column);
    // A name produced by a sensitive expression in a CTE or subquery. References qualified by a
    // base table are that table's own column and do not inherit it.
    const inherited = this.derived.get(column.toLowerCase());
    if (
      inherited &&
      !(resolved && this.isBaseTable(resolved)) &&
      !(decision.reason === "rule" && decision.action === "allow")
    )
      decision = strongest([decision, inherited]);
    if (decision.action === "block" && this.maskedColumnContext !== "output") {
      this.blocked.push(qualifier ? `${qualifier}.${column}` : column);
    }
    if (
      this.policy.restrictMaskedColumns &&
      (decision.action === "mask" || decision.action === "hash") &&
      this.maskedColumnContext === "restricted"
    ) {
      this.restricted.push(qualifier ? `${qualifier}.${column}` : column);
    }
    if (decision.action !== "allow") for (const item of this.items) item.decisions.push(decision);
  }

  private visitDirectColumn(node: unknown, context: MaskedColumnContext = "direct"): void {
    const previous = this.maskedColumnContext;
    this.maskedColumnContext = context;
    this.visit(node);
    this.maskedColumnContext = previous;
  }

  private visitGroupBy(node: unknown): void {
    if (!isNode(node) || !Array.isArray(node.columns)) {
      this.visit(node);
      return;
    }
    for (const column of node.columns) {
      if (isBareColumnRef(column)) this.visitDirectColumn(column);
      else this.visit(column);
    }
  }

  private visitUsing(node: unknown): void {
    if (!Array.isArray(node)) {
      this.visit(node);
      return;
    }
    for (const column of node) {
      if (!isNode(column) || typeof column.value !== "string") {
        this.visit(column);
        continue;
      }
      const name = column.value;
      const decision = strongest([
        decideColumn(this.policy, this.tablesInScope(), name),
        this.derived.get(name.toLowerCase()) ?? ALLOW,
      ]);
      if (decision.action === "block") this.blocked.push(name);
      if (
        this.policy.restrictMaskedColumns &&
        (decision.action === "mask" || decision.action === "hash")
      ) {
        this.restricted.push(name);
      }
    }
  }

  private isBaseTable(name: string): boolean {
    return (
      !this.derivedTables.has(name.toLowerCase()) &&
      this.scopes.some((scope) => scope.tables.includes(name))
    );
  }

  /** Base tables referenced anywhere in the query, for rules on computed output columns. */
  readonly tables = new Set<string>();

  /** Visits a SELECT and returns the decision for each of its output items. */
  visitSelect(select: AstNode): {
    decisions: ColumnDecision[];
    hasStar: boolean;
    names: (string | null)[];
  } {
    const scope = buildScope(select);
    this.scopes.push(scope);
    // CTE names shadow base tables in this SELECT's FROM list, but a CTE body must still be
    // checked as a query in its own right (including when its name matches a hidden table).
    const localCteNames = new Set<string>();
    if (Array.isArray(select.with)) {
      for (const cte of select.with) {
        if (!isNode(cte) || !isNode(cte.name)) continue;
        const name = cte.name.value;
        if (typeof name === "string") localCteNames.add(name.toLowerCase());
      }
    }
    for (const table of scope.tables) {
      const key = table.toLowerCase();
      const isCteReference =
        localCteNames.has(key) || this.cteScopes.some((cteScope) => cteScope.has(key));
      if (!isCteReference) {
        this.tables.add(table);
        if (this.policy.hiddenTables.some((hidden) => tableMatches(hidden, table)))
          this.hiddenTables.add(table);
      }
    }
    const precedingCtes = new Set<string>();
    if (Array.isArray(select.with)) {
      for (const cte of select.with) {
        if (!isNode(cte)) continue;
        const cteName =
          isNode(cte.name) && typeof cte.name.value === "string"
            ? cte.name.value.toLowerCase()
            : null;
        if (cteName) precedingCtes.add(cteName);
        this.cteScopes.push(precedingCtes);
        this.visit(cte);
        this.cteScopes.pop();
        if (cteName) this.derivedTables.add(cteName);
      }
    }
    this.cteScopes.push(localCteNames);
    for (const [key, value] of Object.entries(select)) {
      if (key === "columns" || key === "with" || key === "_next" || key === "groupby") continue;
      if (key === "using") this.visitUsing(value);
      else this.visit(value);
    }
    this.visitGroupBy(select.groupby);
    const decisions: ColumnDecision[] = [];
    const names: (string | null)[] = [];
    let hasStar = false;
    const columns = Array.isArray(select.columns) ? select.columns : [];
    for (const item of columns) {
      if (!isNode(item)) continue;
      const expr = isNode(item.expr) ? item.expr : null;
      const plainColumn = expr?.type === "column_ref" ? columnName(expr) : null;
      if (plainColumn === "*") {
        hasStar = true;
        decisions.push(ALLOW);
        names.push(null);
        continue;
      }
      const context: ItemContext = { decisions: [] };
      this.items.push(context);
      if (isBareColumnRef(expr)) {
        this.visitDirectColumn(expr, this.outputSelects.has(select) ? "output" : "direct");
      } else if (
        expr?.type === "aggr_func" &&
        typeof expr.name === "string" &&
        expr.name.toUpperCase() === "COUNT" &&
        isNode(expr.args) &&
        isBareColumnRef(expr.args.expr) &&
        !expr.over
      ) {
        this.visitDirectColumn(expr.args.expr);
        // Inspect COUNT modifiers and window clauses without making their references eligible.
        for (const [key, value] of Object.entries(expr.args)) {
          if (key !== "expr") this.visit(value);
        }
        for (const [key, value] of Object.entries(expr)) {
          if (key !== "name" && key !== "args") this.visit(value);
        }
      } else {
        this.visit(item.expr);
      }
      this.items.pop();
      const decision = strongest(context.decisions);
      const name = typeof item.as === "string" ? item.as : plainColumn;
      if (decision.action !== "allow") {
        const carried: ColumnDecision = {
          ...decision,
          reason: decision.reason === "rule" ? "rule" : "query",
        };
        for (const outer of this.items) outer.decisions.push(carried);
        if (name) {
          const key = name.toLowerCase();
          this.derived.set(key, strongest([this.derived.get(key) ?? ALLOW, carried]));
        }
      }
      decisions.push(decision);
      names.push(name);
    }
    // ORDER BY 2 and GROUP BY 2 use the second output column, which the column-reference walk
    // cannot see. They follow the same rules as ORDER BY col and GROUP BY col.
    const position = (expr: unknown): number | null =>
      isNode(expr) && expr.type === "number" && typeof expr.value === "number"
        ? expr.value - 1
        : null;
    const outputName = (index: number) => names[index] ?? `output column ${index + 1}`;
    for (const entry of Array.isArray(select.orderby) ? select.orderby : []) {
      const index = position(isNode(entry) ? entry.expr : null);
      if (index === null) continue;
      const action = decisions[index]?.action;
      if (action === "block") this.blocked.push(outputName(index));
      else if (this.policy.restrictMaskedColumns && isMaskedAction(action))
        this.restricted.push(outputName(index));
    }
    const groupColumns =
      isNode(select.groupby) && Array.isArray(select.groupby.columns) ? select.groupby.columns : [];
    for (const expr of groupColumns) {
      const index = position(expr);
      if (index !== null && decisions[index]?.action === "block")
        this.blocked.push(outputName(index));
    }
    this.cteScopes.pop();
    this.scopes.pop();
    return { decisions, hasStar, names };
  }

  /**
   * Visits a SELECT and the branches joined to it by UNION, INTERSECT or EXCEPT. Every set
   * operation except UNION ALL compares rows, so a masked column in any branch would let row
   * counts reveal whether a value exists, the same as a join on it.
   */
  visitSetChain(first: AstNode): ReturnType<Analyzer["visitSelect"]>[] {
    const branches: ReturnType<Analyzer["visitSelect"]>[] = [];
    let compares = false;
    let node: AstNode | null = first;
    while (node && node.type === "select") {
      branches.push(this.visitSelect(node));
      // oxlint-disable-next-line eslint/no-underscore-dangle -- node-sql-parser links set operation branches through `_next`
      const next: AstNode | null = isNode(node._next) ? node._next : null;
      const op = typeof node.set_op === "string" ? node.set_op.toLowerCase() : "";
      if (next && op !== "union all") compares = true;
      node = next;
    }
    if (compares && !branches.some((branch) => branch.hasStar)) {
      // Deduplicating or intersecting on a blocked column compares its values.
      const width = Math.max(...branches.map((branch) => branch.decisions.length));
      for (let index = 0; index < width; index += 1) {
        if (branches.some((branch) => branch.decisions[index]?.action === "block")) {
          const name = branches.map((branch) => branch.names[index]).find(Boolean);
          this.blocked.push(name ?? `output column ${index + 1}`);
        }
      }
    }
    if (compares && this.policy.restrictMaskedColumns) {
      if (branches.some((branch) => branch.hasStar)) {
        // Positions behind * are unknown, so assume they may include masked columns.
        this.restricted.push("* in a UNION, INTERSECT or EXCEPT");
      } else {
        const width = Math.max(...branches.map((branch) => branch.decisions.length));
        for (let index = 0; index < width; index += 1) {
          const masked = branches.some((branch) => isMaskedAction(branch.decisions[index]?.action));
          if (masked) {
            const name = branches.map((branch) => branch.names[index]).find(Boolean);
            this.restricted.push(name ?? `output column ${index + 1}`);
          }
        }
      }
    }
    return branches;
  }

  visit(node: unknown): void {
    if (Array.isArray(node)) {
      for (const child of node) this.visit(child);
      return;
    }
    if (!isNode(node)) return;
    if (node.type === "select") {
      this.visitSetChain(node);
      return;
    }
    if (node.type === "column_ref") {
      this.visitColumnRef(node);
      return;
    }
    if (node.type === "function" || node.type === "aggr_func") {
      const name = functionName(node);
      if (name && UNSAFE_FUNCTIONS.has(name)) this.unsafeFunctions.push(name);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "using") this.visitUsing(value);
      else this.visit(value);
    }
  }

  hasHiddenTables(): boolean {
    return this.hiddenTables.size > 0;
  }
}

function strictParseFailure(): QueryAnalysis {
  return {
    ok: false,
    error: "Strict privacy mode could not analyze this query, so it was not run.",
    hint: "The SQL parser could not read this statement. Simplify the syntax; for example, replace GROUPING SETS with a UNION ALL of separate GROUP BY queries. CTEs, joins, subqueries, window functions and ROLLUP are supported. The privacy mode is global, not per connection: to run this exact SQL, ask the user to change the mode to Balanced in DB MCP Settings.",
  };
}

function hiddenTableFailure(): QueryAnalysis {
  return { ok: false, error: HIDDEN_TABLE_ERROR, hint: HIDDEN_TABLE_HINT };
}

function metadataReferencesHiddenTable(query: string, hiddenTables: readonly string[]): boolean {
  if (SHOW_TABLES_STATEMENT.test(query)) return true;
  const identifiers = query.match(/`(?:``|[^`])+`|"(?:""|[^"])+"|[A-Za-z_$][\w$]*/g) ?? [];
  const normalized = identifiers.map((identifier) =>
    identifier.startsWith("`") || identifier.startsWith('"')
      ? identifier.slice(1, -1).replace(/``/g, "`").replace(/""/g, '"')
      : identifier,
  );
  const identifierNames = new Set(normalized.map((identifier) => identifier.toLowerCase()));
  // Metadata statements carry no schema qualifier to compare, so the unqualified name decides.
  return hiddenTables.some((table) => identifierNames.has(unqualifiedName(table)));
}

/**
 * Checks a read-only SQL query against the privacy policy before it runs. Blocked columns may be
 * selected directly in the outer SELECT list (the engine masks their values) but are rejected in
 * every other clause, and in Strict mode also rejects queries it cannot parse and
 * whole-row references (row_to_json(u)) that would bypass per-column rules.
 */
export function analyzeSqlQuery(
  query: string,
  engine: Exclude<DbEngineType, "mongodb">,
  policy: PrivacyPolicy,
): QueryAnalysis {
  if (METADATA_STATEMENT.test(query)) {
    return policy.hiddenTables.length > 0 &&
      metadataReferencesHiddenTable(query, policy.hiddenTables)
      ? hiddenTableFailure()
      : EMPTY_ANALYSIS;
  }
  const strict = policy.mode === "strict";
  const inner = query.replace(EXPLAIN_PREFIX, "").trim().replace(/;\s*$/, "");

  let ast: unknown;
  try {
    const { parser, database } = parserFor(engine);
    ast = parser.astify(inner, { database });
  } catch {
    return strict || policy.hiddenTables.length > 0 ? strictParseFailure() : EMPTY_ANALYSIS;
  }

  const statements = (Array.isArray(ast) ? ast : [ast]).filter(isNode);
  const root = statements[0];
  if (statements.length !== 1 || root?.type !== "select") {
    return {
      ok: false,
      error: "Only a single SELECT statement can be run through MCP.",
      hint: "Send one read-only SELECT at a time.",
    };
  }

  // The outer SELECT and its UNION branches: their bare columns go straight to the result.
  const outputSelects: AstNode[] = [];
  for (let node: AstNode | null = root; node?.type === "select";) {
    outputSelects.push(node);
    // oxlint-disable-next-line eslint/no-underscore-dangle -- node-sql-parser links set operation branches through `_next`
    node = isNode(node._next) ? node._next : null;
  }
  const analyzer = new Analyzer(
    policy,
    strict && (engine === "postgresql" || engine === "redshift"),
  );
  for (const node of outputSelects) analyzer.outputSelects.add(node);
  // Two passes: the first learns CTE and subquery aliases computed from sensitive columns, the
  // second applies them to references that appear before the alias is defined.
  analyzer.visit(root);
  const firstPassDerived = new Map(analyzer.derived);
  const second = new Analyzer(policy, strict && (engine === "postgresql" || engine === "redshift"));
  for (const node of outputSelects) second.outputSelects.add(node);
  for (const [name, decision] of firstPassDerived) second.derived.set(name, decision);

  const branches = second.visitSetChain(root);

  if (second.hasHiddenTables()) return hiddenTableFailure();

  if (second.unsafeFunctions.length > 0) {
    const names = [...new Set(second.unsafeFunctions)].join(", ");
    return {
      ok: false,
      error: `${names} cannot be used through MCP, because it runs SQL from a string, exports whole tables, or reads files, which bypasses the global privacy policy.`,
      hint: "Write the query directly as a SELECT instead.",
    };
  }
  if (second.blocked.length > 0) {
    const columns = [...new Set(second.blocked)].map((name) => `"${name}"`).join(", ");
    return {
      ok: false,
      error: `The query uses blocked column(s) ${columns} outside the SELECT list. The global privacy policy lets AI clients select blocked columns, which come back masked, but not filter, join, group, sort or compute on them.`,
      hint: "Select these columns directly in the outer SELECT list, or remove them from the other clauses. If access is needed, ask the user to change the column rule in DB MCP.",
    };
  }
  if (second.restricted.length > 0) {
    const columns = [...new Set(second.restricted)].map((name) => `"${name}"`).join(", ");
    return {
      ok: false,
      error: `The query uses masked or hashed column(s) ${columns} outside an allowed direct reference. AI clients may select masked or hashed columns, but may not filter, join, sort or compute on them.`,
      hint: 'Select each masked or hashed column directly, or turn off "Restrict masked columns" in DB MCP if needed.',
    };
  }
  if (second.wholeRowRefs.length > 0) {
    const names = [...new Set(second.wholeRowRefs)].map((name) => `"${name}"`).join(", ");
    return {
      ok: false,
      error: `Whole-row reference ${names} is not allowed in Strict privacy mode, because it returns every column of the row at once.`,
      hint: "Select the columns you need by name instead.",
    };
  }

  // Set operations (UNION) map output columns by position: merge each branch position.
  let positional: ColumnDecision[] | null = null;
  if (!branches.some((entry) => entry.hasStar)) {
    const width = Math.max(...branches.map((entry) => entry.decisions.length));
    positional = Array.from({ length: width }, (_, index) =>
      strongest(branches.map((entry) => entry.decisions[index] ?? ALLOW)),
    );
  }
  return {
    ok: true,
    parsed: true,
    positional,
    derived: second.derived,
    tables: [...second.tables],
  };
}

// ---------------------------------------------------------------------------
// MongoDB: field paths referenced by filter and sort.
// ---------------------------------------------------------------------------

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
  if (!isNode(value)) return;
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
  let dsl: AstNode;
  try {
    const parsed = JSON.parse(query) as unknown;
    if (!isNode(parsed)) return EMPTY_ANALYSIS;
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
    ? [...paths].filter((path) => ["mask", "hash"].includes(decisionsForPath(path).action))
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

export function analyzeQuery(
  query: string,
  engine: DbEngineType,
  policy: PrivacyPolicy,
): QueryAnalysis {
  const anyBlock =
    policy.columnRules.some((rule) => rule.action === "block") ||
    PII_CATEGORIES.some((category) => categoryAction(policy, category) === "block");
  const anyMasked =
    policy.restrictMaskedColumns &&
    (PII_CATEGORIES.some((category) => {
      const action = categoryAction(policy, category);
      return action === "mask" || action === "hash";
    }) ||
      policy.columnRules.some((rule) => rule.action === "mask" || rule.action === "hash"));
  if (engine === "mongodb")
    return anyBlock || anyMasked || policy.hiddenTables.length > 0
      ? analyzeMongoQuery(query, policy)
      : EMPTY_ANALYSIS;
  // Full mode with no overrides has nothing to enforce before the query runs.
  if (
    policy.mode === "full" &&
    !scansValues(policy) &&
    policy.columnRules.length === 0 &&
    policy.hiddenTables.length === 0
  )
    return EMPTY_ANALYSIS;
  return analyzeSqlQuery(query, engine, policy);
}
