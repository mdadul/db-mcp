import type { DbEngineType } from "../api/routes/databases/types.ts";

/**
 * Pre-execution checks for SQL that is known to fail on a given engine. A failure here costs no
 * database round trip, and the message names the construct and a supported equivalent.
 */

export interface LintIssue {
  error: string;
  hint: string;
}

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /<[A-Za-z_][A-Za-z0-9_]*>/,
  /\{\{[^}]*\}\}/,
  /\bYOUR_[A-Z0-9_]+\b/,
];

/** Index just past the closing quote of the literal or identifier that starts at `start`. */
function skipQuoted(sql: string, start: number): number {
  const quote = sql.charAt(start);
  let j = start + 1;
  while (j < sql.length) {
    if (sql.charAt(j) === quote) {
      if (sql.charAt(j + 1) === quote) {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return sql.length;
}

/**
 * Counts the top-level arguments of the call whose opening parenthesis is at `open`.
 * Commas inside nested parentheses or quoted text are not counted. Returns -1 if unclosed.
 */
export function countCallArguments(sql: string, open: number): number {
  let depth = 0;
  let commas = 0;
  let hasContent = false;
  let i = open;
  while (i < sql.length) {
    const ch = sql.charAt(i);
    if (ch === "'" || ch === '"' || ch === "`") {
      hasContent = true;
      i = skipQuoted(sql, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
      if (depth > 1) hasContent = true;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return hasContent ? commas + 1 : 0;
    } else if (depth === 1 && ch === ",") {
      commas += 1;
    } else if (depth >= 1 && !/\s/.test(ch)) {
      hasContent = true;
    }
    i += 1;
  }
  return -1;
}

/** Same text with quoted literals and identifiers blanked out, so indexes still line up. */
function blankQuoted(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql.charAt(i);
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuoted(sql, i);
      out += " ".repeat(end - i);
      i = end;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Calls of `name(` outside quoted text. Returns the index of each opening parenthesis. */
function callOpenings(code: string, name: string): number[] {
  const pattern = new RegExp(`\\b${name}\\s*\\(`, "gi");
  const found: number[] = [];
  for (const match of code.matchAll(pattern)) {
    found.push((match.index ?? 0) + match[0].length - 1);
  }
  return found;
}

function redshiftIssue(sql: string): LintIssue | null {
  const code = blankQuoted(sql);
  if (/\bSTRING_AGG\s*\(/i.test(code)) {
    return {
      error: "STRING_AGG is not supported on Redshift.",
      hint: "Use LISTAGG instead, for example LISTAGG(name, ', ') WITHIN GROUP (ORDER BY name).",
    };
  }
  for (const open of callOpenings(code, "concat")) {
    const args = countCallArguments(sql, open);
    if (args > 2) {
      return {
        error: `CONCAT takes exactly two arguments on Redshift, but this call passes ${args}.`,
        hint: "Chain the pieces with ||, and cast non-text values first, for example CAST(id AS VARCHAR) || ' - ' || name.",
      };
    }
  }
  return null;
}

/**
 * Returns the first problem that the engine is known to reject, or null when the SQL passes.
 * The checks are conservative: they flag only constructs that are known to fail.
 */
export function lintQuery(sql: string, engine: DbEngineType): LintIssue | null {
  if (engine === "mongodb") return null;

  for (const pattern of PLACEHOLDER_PATTERNS) {
    if (pattern.test(sql)) {
      return {
        error: "The query contains placeholder text, such as <name>, {{value}} or YOUR_...",
        hint: "Replace the placeholder with a real column, table or literal value before running the query.",
      };
    }
  }

  if (engine === "redshift") return redshiftIssue(sql);
  return null;
}

/**
 * Turns a database error into the fix for the construct it names, or null when the error is not
 * one we recognise. The message comes from the driver; it is never returned to the client raw.
 */
export function driverErrorHint(message: string, engine: DbEngineType): string | null {
  if (/string_agg/i.test(message) && engine === "redshift") {
    return "STRING_AGG is not supported on Redshift. Use LISTAGG(column, ', ') WITHIN GROUP (ORDER BY column).";
  }
  if (/\bconcat\b/i.test(message) && engine === "redshift") {
    return "Redshift CONCAT takes exactly two text arguments. Chain pieces with || and CAST numbers, for example CAST(id AS VARCHAR) || ' - ' || name.";
  }
  if (/operator does not exist:.*\|\|/i.test(message) || /\|\|.*does not exist/i.test(message)) {
    return "The || operator needs text on both sides. CAST numeric or date columns to VARCHAR first, for example CAST(id AS VARCHAR).";
  }
  if (/function .* does not exist/i.test(message)) {
    return "This function is not available on this database. Check the function name for this engine, or use an equivalent (for example LISTAGG instead of STRING_AGG on Redshift).";
  }
  if (/(relation|table) .* does not exist/i.test(message)) {
    return "The table does not exist under that name. Call get_database_schema with a filter (partial words work) to find the exact name.";
  }
  if (/column .* does not exist/i.test(message)) {
    return "A column name is wrong. Call get_table_schema for the table to see the exact column names.";
  }
  if (/syntax error/i.test(message)) {
    return "The SQL has a syntax error for this engine. Check for placeholder text, unsupported functions, or missing commas and parentheses.";
  }
  return null;
}
