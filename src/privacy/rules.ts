import { detectCategoryByName } from "./detectors.ts";
import {
  actionRank,
  categoryAction,
  type ColumnAction,
  type PiiCategory,
  type PrivacyPolicy,
} from "./policy.ts";

export type DecisionReason = "rule" | "name" | "query";

export interface ColumnDecision {
  action: ColumnAction;
  category: PiiCategory | null;
  /** rule: a manual column rule; name: detected from the column name; query: inherited from an expression. */
  reason: DecisionReason | null;
}

export const ALLOW: ColumnDecision = { action: "allow", category: null, reason: null };

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/**
 * Compares a rule's table with a table seen in a query or result. Unqualified names on either
 * side match any schema, so a rule on "users" covers "public.users" and the reverse.
 */
export function tableMatches(ruleTable: string, actualTable: string): boolean {
  const rule = ruleTable.toLowerCase();
  const actual = actualTable.toLowerCase();
  if (rule === actual) return true;
  if (!rule.includes(".") || !actual.includes("."))
    return lastSegment(rule) === lastSegment(actual);
  return false;
}

/** The table name without its schema, lower-cased. */
export function unqualifiedName(name: string): string {
  return lastSegment(name).toLowerCase();
}

/** True when the table is in the global hidden-tables list. */
export function isHiddenTable(hiddenTables: readonly string[], tableName: string): boolean {
  return hiddenTables.some((hidden) => tableMatches(hidden, tableName));
}

/**
 * Manual rule for a column. A table-specific rule wins over a column-only rule; among rules of the
 * same kind the most restrictive wins. `tables` are the tables the column may come from.
 */
export function matchColumnRule(
  policy: PrivacyPolicy,
  tables: readonly string[],
  column: string,
): ColumnAction | null {
  const name = column.toLowerCase();
  let specific: ColumnAction | null = null;
  let general: ColumnAction | null = null;
  for (const rule of policy.columnRules) {
    if (rule.column.toLowerCase() !== name) continue;
    const ruleTable = rule.table;
    if (ruleTable === null) {
      if (general === null || actionRank(rule.action) > actionRank(general)) general = rule.action;
    } else if (tables.some((table) => tableMatches(ruleTable, table))) {
      if (specific === null || actionRank(rule.action) > actionRank(specific))
        specific = rule.action;
    }
  }
  return specific ?? general;
}

/** Decides what an AI client may see from one column: manual rules first, then name detection. */
export function decideColumn(
  policy: PrivacyPolicy,
  tables: readonly string[],
  column: string,
): ColumnDecision {
  const category = detectCategoryByName(column);
  const rule = matchColumnRule(policy, tables, column);
  if (rule !== null) return { action: rule, category, reason: "rule" };
  if (category) return { action: categoryAction(policy, category), category, reason: "name" };
  return ALLOW;
}

export function strongest(decisions: Iterable<ColumnDecision>): ColumnDecision {
  let result: ColumnDecision = ALLOW;
  for (const decision of decisions) {
    if (
      actionRank(decision.action) > actionRank(result.action) ||
      (result.reason === null && decision.reason !== null && decision.action === result.action)
    ) {
      result = decision;
    }
  }
  return result;
}
