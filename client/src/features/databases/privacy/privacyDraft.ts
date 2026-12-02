import type { PrivacyPolicy, UpdatePrivacyInput } from "@server/privacy/policy.ts";

import {
  LIMIT_BOUNDS,
  MAX_COLUMN_RULES,
  MAX_HIDDEN_TABLES,
  MODE_CATEGORY_DEFAULTS,
  PII_CATEGORIES,
  type ColumnAction,
  type PiiCategory,
  type PrivacyMode,
} from "../types";

/** Editable form state for the global AI privacy policy. Numbers stay strings while typing. */
export interface PrivacyDraft {
  mode: PrivacyMode;
  restrictMaskedColumns: boolean;
  categoryActions: Partial<Record<PiiCategory, ColumnAction>>;
  hiddenTables: PrivacyTableDraft[];
  columnRules: PrivacyRuleDraft[];
  limits: { maxRows: string; maxResponseKb: string; timeoutSeconds: string };
}

export interface PrivacyRuleDraft {
  /** Stable React key; not sent to the server. */
  key: string;
  table: string;
  column: string;
  action: ColumnAction;
}

export interface PrivacyTableDraft {
  /** Stable React key; not sent to the server. */
  key: string;
  name: string;
}

export const RESPONSE_KB_BOUNDS = {
  min: LIMIT_BOUNDS.maxResponseBytes.min / 1024,
  max: LIMIT_BOUNDS.maxResponseBytes.max / 1024,
};
export const TIMEOUT_SECONDS_BOUNDS = {
  min: LIMIT_BOUNDS.timeoutMs.min / 1000,
  max: LIMIT_BOUNDS.timeoutMs.max / 1000,
};

let nextRuleKey = 0;
export function newRuleKey(): string {
  nextRuleKey += 1;
  return `rule-${nextRuleKey}`;
}

let nextTableKey = 0;
export function newTableKey(): string {
  nextTableKey += 1;
  return `hidden-table-${nextTableKey}`;
}

/** New connections start in Strict mode with default limits. */
export function defaultPrivacyDraft(): PrivacyDraft {
  return {
    mode: "strict",
    restrictMaskedColumns: true,
    categoryActions: {},
    hiddenTables: [],
    columnRules: [],
    limits: {
      maxRows: String(LIMIT_BOUNDS.maxRows.default),
      maxResponseKb: String(LIMIT_BOUNDS.maxResponseBytes.default / 1024),
      timeoutSeconds: String(LIMIT_BOUNDS.timeoutMs.default / 1000),
    },
  };
}

export function draftFromPolicy(policy: PrivacyPolicy): PrivacyDraft {
  return {
    mode: policy.mode,
    restrictMaskedColumns: policy.restrictMaskedColumns,
    categoryActions: { ...policy.categoryActions },
    hiddenTables: policy.hiddenTables.map((name) => ({ key: newTableKey(), name })),
    columnRules: policy.columnRules.map((rule) => ({
      key: newRuleKey(),
      table: rule.table ?? "",
      column: rule.column,
      action: rule.action,
    })),
    limits: {
      maxRows: String(policy.limits.maxRows),
      maxResponseKb: String(Math.round(policy.limits.maxResponseBytes / 1024)),
      timeoutSeconds: String(Math.round(policy.limits.timeoutMs / 1000)),
    },
  };
}

/** Action applied to a category: its override, or the mode default. */
export function effectiveCategoryAction(draft: PrivacyDraft, category: PiiCategory): ColumnAction {
  return draft.categoryActions[category] ?? MODE_CATEGORY_DEFAULTS[draft.mode][category];
}

/** Sets a category action, dropping the override when it matches the mode default. */
export function withCategoryAction(
  draft: PrivacyDraft,
  category: PiiCategory,
  action: ColumnAction,
): PrivacyDraft {
  const categoryActions = { ...draft.categoryActions };
  if (MODE_CATEGORY_DEFAULTS[draft.mode][category] === action) delete categoryActions[category];
  else categoryActions[category] = action;
  return { ...draft, categoryActions };
}

/** Changing the mode keeps only overrides that still differ from the new mode's defaults. */
export function withMode(draft: PrivacyDraft, mode: PrivacyMode): PrivacyDraft {
  const categoryActions: PrivacyDraft["categoryActions"] = {};
  for (const category of PII_CATEGORIES) {
    const action = draft.categoryActions[category];
    if (action && action !== MODE_CATEGORY_DEFAULTS[mode][category])
      categoryActions[category] = action;
  }
  return { ...draft, mode, categoryActions };
}

function parseBounded(
  raw: string,
  bounds: { min: number; max: number },
  label: string,
  unit = "",
): { value?: number; error?: string } {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    return {
      error: `${label} must be a whole number from ${bounds.min} to ${bounds.max}${unit}.`,
    };
  }
  return { value };
}

export type PrivacyErrors = Record<string, string>;

/** Validates the draft and builds the API payload. Error keys: limit names and rule keys. */
export function buildPrivacyInput(draft: PrivacyDraft): {
  input: UpdatePrivacyInput | null;
  errors: PrivacyErrors;
} {
  const errors: PrivacyErrors = {};
  const maxRows = parseBounded(draft.limits.maxRows, LIMIT_BOUNDS.maxRows, "Max rows");
  const responseKb = parseBounded(
    draft.limits.maxResponseKb,
    RESPONSE_KB_BOUNDS,
    "Response size",
    " KB",
  );
  const timeout = parseBounded(
    draft.limits.timeoutSeconds,
    TIMEOUT_SECONDS_BOUNDS,
    "Timeout",
    " seconds",
  );
  if (maxRows.error) errors.maxRows = maxRows.error;
  if (responseKb.error) errors.maxResponseKb = responseKb.error;
  if (timeout.error) errors.timeoutSeconds = timeout.error;

  if (draft.hiddenTables.length > MAX_HIDDEN_TABLES)
    errors.hiddenTables = `Use at most ${MAX_HIDDEN_TABLES} hidden tables.`;
  const hiddenTables: string[] = [];
  const seenHiddenTables = new Set<string>();
  for (const table of draft.hiddenTables) {
    const name = table.name.trim();
    if (!name) errors[table.key] = "Enter a table name, e.g. users.";
    else if (name.length > 255) errors[table.key] = "Table names must be 255 characters or fewer.";
    else if (!seenHiddenTables.has(name.toLowerCase())) {
      seenHiddenTables.add(name.toLowerCase());
      hiddenTables.push(name);
    }
  }

  if (draft.columnRules.length > MAX_COLUMN_RULES)
    errors.columnRules = `Use at most ${MAX_COLUMN_RULES} column rules.`;
  for (const rule of draft.columnRules) {
    const column = rule.column.trim();
    if (!column) errors[rule.key] = "Enter a column name, e.g. email.";
    else if (column.length > 255 || rule.table.trim().length > 255)
      errors[rule.key] = "Table and column names must be 255 characters or fewer.";
  }

  if (
    Object.keys(errors).length > 0 ||
    maxRows.value === undefined ||
    responseKb.value === undefined ||
    timeout.value === undefined
  )
    return { input: null, errors };
  return {
    errors,
    input: {
      mode: draft.mode,
      confirmFullAccess: draft.mode === "full",
      restrictMaskedColumns: draft.restrictMaskedColumns,
      categoryActions: draft.categoryActions,
      hiddenTables,
      columnRules: draft.columnRules.map((rule) => ({
        table: rule.table.trim() || null,
        column: rule.column.trim(),
        action: rule.action,
      })),
      limits: {
        maxRows: maxRows.value,
        maxResponseBytes: responseKb.value * 1024,
        timeoutMs: timeout.value * 1000,
      },
    },
  };
}
