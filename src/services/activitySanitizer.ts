import type { DbEngineType } from "@server/domain/dbEngine.ts";

/** Keys and assignments that name a credential. Shared by the key and assignment matchers below. */
const SECRET_WORDS = "password|passwd|secret|token|api[_-]?key|authorization|credential";
const MAX_TOOL_ARGS_BYTES = 2 * 1024;
const SENSITIVE_ARGUMENT_KEY = new RegExp(`${SECRET_WORDS}|connectionstring|dsn`, "i");
const SENSITIVE_ASSIGNMENT = new RegExp(
  `(${SECRET_WORDS})(\\s*[=:]\\s*)(?:'[^']*'|"[^"]*"|[^\\s,;&)]+)`,
  "gi",
);
const URL_PASSWORD = /([a-z][a-z\d+.-]*:\/\/[^:/\s@]+:)[^@/\s]+@/gi;
// A quoted value runs to its closing quote, or to the end of the text when it is never closed, so
// part of a literal is never stored. Backslash escapes are honoured because MySQL uses them. For
// PostgreSQL, where a backslash is an ordinary character, this redacts more than necessary, which
// is the safe direction for a log.
const SINGLE_QUOTED = /'(?:''|\\[\s\S]|[^'\\])*(?:'|$)/g;
const DOUBLE_QUOTED = /"(?:""|\\[\s\S]|[^"\\])*(?:"|$)/g;
/** Engines where a double-quoted name is an identifier rather than a string value. */
const DOUBLE_QUOTES_NAME_IDENTIFIERS: ReadonlySet<DbEngineType> = new Set([
  "postgresql",
  "redshift",
]);

function sanitizeText(value: string): string {
  return value
    .replace(URL_PASSWORD, "$1[REDACTED]@")
    .replace(SENSITIVE_ASSIGNMENT, "$1$2[REDACTED]");
}

/**
 * Redacts SQL string literals and credential-looking assignments before the text is stored.
 * On PostgreSQL and Redshift, double quotes name identifiers, so they are kept for the activity
 * view. Without an engine, or on an engine where double quotes can hold a value (MySQL), they are
 * redacted too.
 */
export function sanitizeQuery(query: string, engine?: DbEngineType): string {
  const literalsRedacted = query.replace(SINGLE_QUOTED, "'[REDACTED]'");
  const keepIdentifiers = engine !== undefined && DOUBLE_QUOTES_NAME_IDENTIFIERS.has(engine);
  const quotedRedacted = keepIdentifiers
    ? literalsRedacted
    : literalsRedacted.replace(DOUBLE_QUOTED, "'[REDACTED]'");
  return sanitizeText(quotedRedacted);
}

function redactArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactArguments);
  if (typeof value === "string") return sanitizeText(value);
  if (typeof value !== "object" || value === null) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (SENSITIVE_ARGUMENT_KEY.test(key)) return [key, "[REDACTED]"];
      if (key.toLowerCase() === "query" && typeof item === "string")
        return [key, sanitizeQuery(item)];
      return [key, redactArguments(item)];
    }),
  );
}

/** Serialises tool arguments for activity details without exposing credentials. */
export function sanitizeToolArgs(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      /* Preserve non-JSON values after applying string redaction. */
    }
  }

  const serialized = JSON.stringify(redactArguments(parsed));
  if (serialized === undefined) return null;
  const encoded = new TextEncoder().encode(serialized);
  if (encoded.byteLength <= MAX_TOOL_ARGS_BYTES) return serialized;

  const suffix = new TextEncoder().encode("…");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let end = MAX_TOOL_ARGS_BYTES - suffix.byteLength; end >= 0; end -= 1) {
    try {
      return `${decoder.decode(encoded.slice(0, end))}…`;
    } catch {
      /* Trim any partial multibyte character before appending the marker. */
    }
  }
  return "…";
}
