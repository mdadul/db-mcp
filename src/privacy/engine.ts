import type { ResultField } from "@server/services/dbExecutor.ts";

import type { PrivacyAuditSummary } from "./constants.ts";
import { VALUE_DETECTORS } from "./detectors.ts";
import { blockValue, hashString, hashValue, maskString, maskValue } from "./maskers.ts";
import {
  categoryAction,
  scansValues,
  type ColumnAction,
  type PiiCategory,
  type PrivacyMode,
  type PrivacyPolicy,
} from "./policy.ts";
import {
  decideColumn,
  strongest,
  tableMatches,
  type ColumnDecision,
  type DecisionReason,
} from "./rules.ts";

// ---------------------------------------------------------------------------
// Result sanitization: the last step before rows leave the server for an AI client.
// ---------------------------------------------------------------------------

export interface ColumnReport {
  name: string;
  action: Exclude<ColumnAction, "allow">;
  category: PiiCategory | null;
  reason: DecisionReason | null;
}

export interface PrivacyReport {
  mode: PrivacyMode;
  /** Output columns that were masked, hashed or blocked, and why. */
  columns: ColumnReport[];
  /** Values replaced because their whole column is masked, hashed or blocked. */
  maskedValues: number;
  /** PII found by value patterns inside otherwise allowed columns, per category. */
  valueDetections: Partial<Record<PiiCategory, number>>;
  /** Nested keys (JSON values, MongoDB sub-documents) masked by a block decision. */
  blockedNestedFields: number;
}

/** What the analyzer learned about the query; the empty value is used when nothing is known. */
export interface AnalysisHints {
  positional: ColumnDecision[] | null;
  derived: Map<string, ColumnDecision>;
  tables: string[];
}

export const EMPTY_ANALYSIS_HINTS: AnalysisHints = {
  positional: null,
  derived: new Map(),
  tables: [],
};

const MAX_JSON_TEXT_BYTES = 256 * 1024;

class Sanitizer {
  readonly report: PrivacyReport;
  private readonly policy: PrivacyPolicy;
  private readonly scanning: boolean;
  private readonly activeDetectors: typeof VALUE_DETECTORS;

  constructor(policy: PrivacyPolicy) {
    this.policy = policy;
    this.scanning = scansValues(policy);
    this.activeDetectors = VALUE_DETECTORS.filter(
      (detector) => categoryAction(policy, detector.category) !== "allow",
    );
    this.report = {
      mode: policy.mode,
      columns: [],
      maskedValues: 0,
      valueDetections: {},
      blockedNestedFields: 0,
    };
  }

  /** Replaces PII found by value patterns inside free text. */
  scanString(text: string): string {
    if (!this.scanning || text.length === 0) return text;
    const trimmed = text.trimStart();
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      text.length <= MAX_JSON_TEXT_BYTES
    ) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (typeof parsed === "object" && parsed !== null) {
          return JSON.stringify(this.sanitizeNested(parsed, null, []));
        }
      } catch {
        /* not JSON: scan as text */
      }
    }
    let result = text;
    for (const detector of this.activeDetectors) {
      const action = categoryAction(this.policy, detector.category);
      result = result.replace(detector.pattern, (match) => {
        if (detector.validate && !detector.validate(match)) return match;
        this.report.valueDetections[detector.category] =
          (this.report.valueDetections[detector.category] ?? 0) + 1;
        // Blocked values found inside free text get the same category mask as masked ones.
        if (action === "hash") return hashString(match);
        return maskString(match, detector.category);
      });
    }
    return result;
  }

  applyColumnAction(value: unknown, decision: ColumnDecision): unknown {
    if (value === null || value === undefined) return value;
    this.report.maskedValues += 1;
    if (decision.action === "block") return blockValue(value, decision.category);
    return decision.action === "hash" ? hashValue(value) : maskValue(value, decision.category);
  }

  /** Sanitizes a value with no column-wide decision: nested keys are checked, text is scanned. */
  sanitizeNested(value: unknown, path: string | null, tables: readonly string[]): unknown {
    if (typeof value === "string") return this.scanString(value);
    if (typeof value === "number" || typeof value === "bigint") {
      if (!this.scanning) return value;
      const text = String(value);
      const scanned = this.scanString(text);
      return scanned === text ? value : scanned;
    }
    if (Array.isArray(value)) return value.map((item) => this.sanitizeNested(item, path, tables));
    if (typeof value !== "object" || value === null) return value;

    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      // A rule on the full path ("profile.email") is the most specific signal and wins outright.
      const byPath = decideColumn(this.policy, tables, childPath);
      const decision =
        byPath.reason === "rule"
          ? byPath
          : strongest([byPath, decideColumn(this.policy, tables, key)]);
      if (decision.action === "block") this.report.blockedNestedFields += 1;
      if (decision.action !== "allow") {
        output[key] = this.applyColumnAction(item, decision);
      } else if (decision.reason === "rule") {
        output[key] = item; // explicit allow: the user vouched for this field
      } else {
        output[key] = this.sanitizeNested(item, childPath, tables);
      }
    }
    return output;
  }
}

function outputNames(rows: Record<string, unknown>[], fields: ResultField[]): string[] {
  const names = new Set<string>();
  for (const field of fields) names.add(field.name);
  for (const row of rows) for (const key of Object.keys(row)) names.add(key);
  return [...names];
}

/**
 * Decides one output column from every available signal and keeps the most restrictive:
 * the driver's origin column, the query expression at its position, aliases computed from
 * sensitive columns, and the output name itself.
 */
function decideOutputColumn(
  policy: PrivacyPolicy,
  name: string,
  fields: ResultField[],
  context: AnalysisHints,
): { decision: ColumnDecision; tables: string[]; hidden: boolean } {
  const candidates: ColumnDecision[] = [];
  let hidden = false;
  const originTables = new Set<string>();
  let nameIsOriginColumn = false;
  const positional =
    context.positional && context.positional.length === fields.length ? context.positional : null;

  fields.forEach((field, index) => {
    if (field.name !== name) return;
    const fieldTable = field.table;
    if (fieldTable && policy.hiddenTables.some((table) => tableMatches(table, fieldTable))) {
      candidates.push({ action: "block", category: null, reason: "rule" });
      hidden = true;
    }
    if (field.column) {
      const tables = field.table ? [field.table] : context.tables;
      if (field.table) originTables.add(field.table);
      candidates.push(decideColumn(policy, tables, field.column));
      if (field.column.toLowerCase() === name.toLowerCase()) nameIsOriginColumn = true;
    }
    const atPosition = positional?.[index];
    if (atPosition) candidates.push(atPosition);
  });

  const derived = context.derived.get(name.toLowerCase());
  if (derived) candidates.push(derived);

  const tables = originTables.size > 0 ? [...originTables] : context.tables;
  // The output name is a fallback signal. When it is the origin column's own name, the origin
  // decision already covers it, and must win so a manual "allow" rule is honoured.
  if (!nameIsOriginColumn) candidates.push(decideColumn(policy, tables, name));
  return { decision: strongest(candidates), tables, hidden };
}

export interface SanitizedResult {
  rows: Record<string, unknown>[];
  columns: string[];
  report: PrivacyReport;
}

/** Applies the policy to query results. Rows must already be JSON-safe (see toJsonSafe). */
export function sanitizeResult(
  policy: PrivacyPolicy,
  rows: Record<string, unknown>[],
  fields: ResultField[],
  context: AnalysisHints = EMPTY_ANALYSIS_HINTS,
): SanitizedResult {
  const sanitizer = new Sanitizer(policy);
  const names = outputNames(rows, fields);
  const plans = names.map((name) => {
    const { decision, tables, hidden } = decideOutputColumn(policy, name, fields, context);
    return { name, decision, tables, hidden };
  });

  for (const plan of plans) {
    if (plan.decision.action !== "allow") {
      sanitizer.report.columns.push({
        name: plan.name,
        action: plan.decision.action,
        category: plan.decision.category,
        reason: plan.decision.reason,
      });
    }
  }

  const sanitizedRows = rows.map((row) => {
    const output: Record<string, unknown> = {};
    for (const plan of plans) {
      // Columns from hidden tables never leave the server, not even masked.
      if (plan.hidden || !(plan.name in row)) continue;
      const value = row[plan.name];
      switch (plan.decision.action) {
        case "block":
        case "mask":
        case "hash":
          output[plan.name] = sanitizer.applyColumnAction(value, plan.decision);
          break;
        default:
          output[plan.name] =
            plan.decision.reason === "rule"
              ? value
              : sanitizer.sanitizeNested(value, plan.name, plan.tables);
      }
    }
    return output;
  });

  return {
    rows: sanitizedRows,
    columns: plans.filter((plan) => !plan.hidden).map((plan) => plan.name),
    report: sanitizer.report,
  };
}

/** Drops trailing rows so the serialized rows stay within maxBytes. */
export function capResponseSize(
  rows: Record<string, unknown>[],
  maxBytes: number,
): { rows: Record<string, unknown>[]; truncated: boolean } {
  let total = 2; // []
  for (let index = 0; index < rows.length; index += 1) {
    total += Buffer.byteLength(JSON.stringify(rows[index])) + (index > 0 ? 1 : 0);
    if (total > maxBytes) return { rows: rows.slice(0, index), truncated: true };
  }
  return { rows, truncated: false };
}

// ---------------------------------------------------------------------------
// Error messages: drivers echo values ("invalid input syntax for type integer: \"a@b.com\""),
// so an error is a result too.
// ---------------------------------------------------------------------------

const VALUE_ECHO_PATTERNS: [RegExp, string][] = [
  [/(invalid input (?:syntax|value) for [^:]*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[REDACTED]"'],
  [/(value\s+)"(?:[^"\\]|\\.)*"(\s+is out of range)/gi, '$1"[REDACTED]"$2'],
  [/(Key \([^)]*\)=\()[^)]*(\))/g, "$1[REDACTED]$2"],
  [/((?:Truncated )?[Ii]ncorrect [\w ]+ value:\s*)'(?:[^'\\]|\\.)*'/g, "$1'[REDACTED]'"],
  [/(Duplicate entry\s+)'(?:[^'\\]|\\.)*'/gi, "$1'[REDACTED]'"],
  [/(\bvalue:?\s+)(["'])(?:(?!\2).){1,500}\2/gi, "$1$2[REDACTED]$2"],
];

/** Scans free text (a column default, an error, a field name) for value-pattern PII. */
export function scanText(policy: PrivacyPolicy, text: string): string {
  return new Sanitizer(policy).scanString(text);
}

const MAX_ERROR_LENGTH = 500;

export function sanitizeErrorMessage(message: string, policy: PrivacyPolicy): string {
  let result = message.replace(/password=['"][^'"]*['"]/gi, "password=***");
  if (policy.mode !== "full" || scansValues(policy)) {
    for (const [pattern, replacement] of VALUE_ECHO_PATTERNS) {
      result = result.replace(pattern, replacement);
    }
    result = new Sanitizer(policy).scanString(result);
  }
  return result.length > MAX_ERROR_LENGTH ? `${result.slice(0, MAX_ERROR_LENGTH)}…` : result;
}

export type { PrivacyAuditSummary };

export function auditSummary(
  report: PrivacyReport | null,
  truncatedBy: PrivacyAuditSummary["truncated_by"],
  rejected = false,
): PrivacyAuditSummary {
  const columnsWith = (action: ColumnReport["action"]) =>
    report?.columns.filter((column) => column.action === action).map((column) => column.name) ?? [];
  return {
    masked_columns: columnsWith("mask"),
    hashed_columns: columnsWith("hash"),
    blocked_columns: columnsWith("block"),
    masked_values: report?.maskedValues ?? 0,
    value_detections: report?.valueDetections ?? {},
    blocked_nested_fields: report?.blockedNestedFields ?? 0,
    truncated_by: truncatedBy,
    rejected,
  };
}
