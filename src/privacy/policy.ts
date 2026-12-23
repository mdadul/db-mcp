import { z } from "zod";

import {
  COLUMN_ACTIONS,
  LIMIT_BOUNDS,
  MAX_COLUMN_RULES,
  MAX_HIDDEN_TABLES,
  MODE_CATEGORY_DEFAULTS,
  PII_CATEGORIES,
  PRIVACY_MODES,
  type ColumnAction,
  type PiiCategory,
  type PrivacyMode,
} from "./constants.ts";

export * from "./constants.ts";

// ---------------------------------------------------------------------------
// Privacy policy: what AI clients may see from every database connection.
// Applies to MCP responses only. The user's own views in the app are not filtered.
// ---------------------------------------------------------------------------

/** Longest table or column name accepted in a rule or hidden-table entry. */
const MAX_RULE_NAME_LENGTH = 255;

export const ColumnRuleSchema = z.object({
  /** Table name, optionally schema-qualified. Null applies the rule to the column in every table. */
  table: z.string().trim().min(1).max(MAX_RULE_NAME_LENGTH).nullable().default(null),
  /** Column name. For MongoDB and JSON values, a dotted path such as "profile.email". */
  column: z.string().trim().min(1).max(MAX_RULE_NAME_LENGTH),
  action: z.enum(COLUMN_ACTIONS),
});
export type ColumnRule = z.infer<typeof ColumnRuleSchema>;

const boundedInt = (bounds: { min: number; max: number; default: number }) =>
  z.number().int().min(bounds.min).max(bounds.max).default(bounds.default);

export const PrivacyLimitsSchema = z.object({
  /** Ceiling on rows per query. The tool's `limit` argument cannot exceed it. */
  maxRows: boundedInt(LIMIT_BOUNDS.maxRows),
  /** Ceiling on the serialized rows in one response; rows past it are dropped. */
  maxResponseBytes: boundedInt(LIMIT_BOUNDS.maxResponseBytes),
  /** Query execution limit. Enforced by the server on PostgreSQL, MySQL and MongoDB. */
  timeoutMs: boundedInt(LIMIT_BOUNDS.timeoutMs),
});
export type PrivacyLimits = z.infer<typeof PrivacyLimitsSchema>;

export const PrivacySettingsSchema = z.object({
  categoryActions: z.partialRecord(z.enum(PII_CATEGORIES), z.enum(COLUMN_ACTIONS)).prefault({}),
  columnRules: z.array(ColumnRuleSchema).max(MAX_COLUMN_RULES).prefault([]),
  hiddenTables: z
    .array(z.string().trim().min(1).max(MAX_RULE_NAME_LENGTH))
    .max(MAX_HIDDEN_TABLES)
    .prefault([]),
  restrictMaskedColumns: z.boolean().default(true),
  limits: PrivacyLimitsSchema.prefault({}),
});
export type PrivacySettings = z.infer<typeof PrivacySettingsSchema>;

export interface PrivacyPolicy extends PrivacySettings {
  mode: PrivacyMode;
}

export const UpdatePrivacySchema = PrivacySettingsSchema.extend({
  mode: z.enum(PRIVACY_MODES),
  /** Full mode returns original values to AI clients, so the caller must opt in explicitly. */
  confirmFullAccess: z.boolean().optional(),
}).superRefine((input, context) => {
  if (input.mode === "full" && input.confirmFullAccess !== true) {
    context.addIssue({
      code: "custom",
      path: ["confirmFullAccess"],
      message: "Full mode returns original values to AI clients; set confirmFullAccess to true",
    });
  }
});
export type UpdatePrivacyInput = z.infer<typeof UpdatePrivacySchema>;

export function isPrivacyMode(value: unknown): value is PrivacyMode {
  return typeof value === "string" && (PRIVACY_MODES as readonly string[]).includes(value);
}

export function defaultSettings(): PrivacySettings {
  return PrivacySettingsSchema.parse({});
}

/**
 * Builds the effective policy from stored columns. Anything unreadable falls back to Strict
 * defaults: a corrupt policy must never widen what an AI client sees.
 */
export function policyFromStorage(mode: unknown, settingsJson: string | null): PrivacyPolicy {
  const effectiveMode: PrivacyMode = isPrivacyMode(mode) ? mode : "strict";
  if (!settingsJson) return { mode: effectiveMode, ...defaultSettings() };
  try {
    const parsed = PrivacySettingsSchema.safeParse(JSON.parse(settingsJson));
    if (parsed.success) return { mode: effectiveMode, ...parsed.data };
  } catch {
    /* fall through */
  }
  return { mode: "strict", ...defaultSettings() };
}

export function categoryAction(policy: PrivacyPolicy, category: PiiCategory): ColumnAction {
  return policy.categoryActions[category] ?? MODE_CATEGORY_DEFAULTS[policy.mode][category];
}

export function actionRank(action: ColumnAction): number {
  return COLUMN_ACTIONS.indexOf(action);
}

/** True for the actions that hide a value's content: mask and hash. */
export function isMaskingAction(action: string | undefined): boolean {
  return action === "mask" || action === "hash";
}

/** True when a category or column rule blocks a column, so the query must not reference it. */
export function hasBlockRule(policy: PrivacyPolicy): boolean {
  return (
    policy.columnRules.some((rule) => rule.action === "block") ||
    PII_CATEGORIES.some((category) => categoryAction(policy, category) === "block")
  );
}

/** True when any category needs detection; Full mode without overrides skips scanning entirely. */
export function scansValues(policy: PrivacyPolicy): boolean {
  return PII_CATEGORIES.some((category) => categoryAction(policy, category) !== "allow");
}
