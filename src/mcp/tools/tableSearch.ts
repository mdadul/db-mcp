/**
 * Ranks table names against a free-text filter. A filter matches when enough of its words appear
 * in the name, allowing one-letter typos in longer words. Names may be schema-qualified
 * (for example "analytics.orders"), so the schema part is matched too.
 */

export interface SearchableTable {
  table_name: string;
  table_type: string | null;
}

export interface RankedTable extends SearchableTable {
  /** Share of the filter's words that matched, from 0 to 1. */
  match_score: number;
}

/** Share of filter words that must match before a table is returned. */
const MIN_MATCH_SCORE = 0.5;
/** Words shorter than this must match exactly (as substrings), not approximately. */
const MIN_FUZZY_WORD_LENGTH = 4;
/** How many close names to suggest when nothing matches. */
const SUGGESTION_COUNT = 5;

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** Levenshtein distance. Words are short, so the full table is cheap. */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function wordMatches(word: string, name: string, nameWords: string[]): boolean {
  if (name.includes(word)) return true;
  if (word.length < MIN_FUZZY_WORD_LENGTH) return false;
  return nameWords.some((candidate) => editDistance(word, candidate) <= 1);
}

/** Share of the filter's words found in the table name, from 0 to 1. */
export function matchScore(filter: string, tableName: string): number {
  const filterWords = tokenize(filter);
  if (filterWords.length === 0) return 1;
  const name = tableName.toLowerCase();
  const nameWords = tokenize(tableName);
  const matched = filterWords.filter((word) => wordMatches(word, name, nameWords)).length;
  return matched / filterWords.length;
}

export interface TableSearchResult {
  matches: RankedTable[];
  /** Closest names when nothing matched, so the caller can suggest them. */
  suggestions: RankedTable[];
}

/** Average edit distance from each filter word to its closest word in the name. Lower is closer. */
function closeness(filter: string, tableName: string): number {
  const filterWords = tokenize(filter);
  const nameWords = tokenize(tableName);
  if (filterWords.length === 0 || nameWords.length === 0) return Number.POSITIVE_INFINITY;
  const total = filterWords.reduce(
    (sum, word) => sum + Math.min(...nameWords.map((candidate) => editDistance(word, candidate))),
    0,
  );
  return total / filterWords.length;
}

/** Returns tables that match the filter, best match first. Without a filter, returns all tables. */
export function searchTables(tables: SearchableTable[], filter?: string): TableSearchResult {
  if (!filter || tokenize(filter).length === 0) {
    return { matches: tables.map((t) => ({ ...t, match_score: 1 })), suggestions: [] };
  }

  const scored = tables
    .map((t) => ({
      ...t,
      match_score: matchScore(filter, t.table_name),
      distance: closeness(filter, t.table_name),
    }))
    .sort(
      (a, b) =>
        b.match_score - a.match_score ||
        a.distance - b.distance ||
        a.table_name.length - b.table_name.length,
    )
    .map(({ distance: _distance, ...table }) => table);

  const matches = scored.filter((t) => t.match_score >= MIN_MATCH_SCORE);
  return {
    matches,
    suggestions: matches.length > 0 ? [] : scored.slice(0, SUGGESTION_COUNT),
  };
}
