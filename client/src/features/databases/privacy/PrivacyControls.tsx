import { Plus, Shield, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Field } from "@/components/ui/Field";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/NumberInput";
import { RadioCards } from "@/components/ui/RadioCards";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/Select";
import { Switch } from "@/components/ui/Switch";

import {
  CATEGORY_EXAMPLES,
  CATEGORY_LABELS,
  COLUMN_ACTIONS,
  LIMIT_BOUNDS,
  MAX_COLUMN_RULES,
  MAX_HIDDEN_TABLES,
  MODE_CATEGORY_DEFAULTS,
  PII_CATEGORIES,
  type ColumnAction,
  type PrivacyMode,
} from "../types";
import {
  effectiveCategoryAction,
  defaultPrivacyDraft,
  newRuleKey,
  newTableKey,
  RESPONSE_KB_BOUNDS,
  TIMEOUT_SECONDS_BOUNDS,
  withCategoryAction,
  withMode,
  type PrivacyDraft,
  type PrivacyErrors,
  type PrivacyRuleDraft,
} from "./privacyDraft";

const MODE_OPTIONS = [
  {
    value: "strict",
    title: "Strict",
    description: "Blocks secrets, IDs and card numbers. Masks other personal data.",
    icon: ShieldCheck,
  },
  {
    value: "balanced",
    title: "Balanced",
    description: "Masks personal data and blocks secrets. Names are returned as is.",
    icon: Shield,
  },
  {
    value: "full",
    title: "Full",
    description: "Returns original values. Your column rules still apply.",
    icon: ShieldAlert,
  },
] as const satisfies readonly {
  value: PrivacyMode;
  title: string;
  description: string;
  icon: typeof Shield;
}[];

const MODE_TITLES: Record<PrivacyMode, string> = {
  strict: "Strict",
  balanced: "Balanced",
  full: "Full",
};

const ACTION_LABELS: Record<ColumnAction, string> = {
  allow: "Allow",
  mask: "Mask",
  hash: "Hash",
  block: "Block",
};
const ACTION_OPTIONS = COLUMN_ACTIONS.map((value) => ({ value, label: ACTION_LABELS[value] }));

/** Controls for what AI clients receive from one connection through MCP. */
export function PrivacyControls({
  value,
  errors,
  onChange,
}: {
  value: PrivacyDraft;
  errors: PrivacyErrors;
  onChange: (next: PrivacyDraft) => void;
}) {
  const [confirmFull, setConfirmFull] = useState(false);
  const changedCategories = PII_CATEGORIES.filter(
    (category) => value.categoryActions[category] !== undefined,
  ).length;

  const setRule = (key: string, patch: Partial<PrivacyRuleDraft>) =>
    onChange({
      ...value,
      columnRules: value.columnRules.map((rule) =>
        rule.key === key ? { ...rule, ...patch } : rule,
      ),
    });
  const setHiddenTable = (key: string, name: string) =>
    onChange({
      ...value,
      hiddenTables: value.hiddenTables.map((table) =>
        table.key === key ? { ...table, name } : table,
      ),
    });
  const setLimit = (key: keyof PrivacyDraft["limits"], next: string) =>
    onChange({ ...value, limits: { ...value.limits, [key]: next } });

  return (
    <div className="flex flex-col gap-4 p-3.5">
      <Field label="Privacy mode">
        <RadioCards
          value={value.mode}
          options={MODE_OPTIONS}
          ariaLabel="Privacy mode"
          className="@md:grid-cols-3"
          onChange={(mode) => {
            if (mode === value.mode) return;
            if (mode === "full") setConfirmFull(true);
            else onChange(withMode(value, mode));
          }}
        />
      </Field>

      <div className="flex flex-col gap-1">
        <h3 className="text-ui-sm font-medium">Hidden tables</h3>
        <p className="text-ui-sm text-muted-foreground">
          AI clients cannot see or query these tables. Names match in every connection; use
          schema.table to target one schema.
        </p>
        {value.hiddenTables.length === 0 && (
          <p className="text-ui-sm text-muted-foreground">No hidden tables.</p>
        )}
        {value.hiddenTables.length > 0 && (
          <ul className="mt-1 flex flex-col gap-2">
            {value.hiddenTables.map((table) => (
              <li key={table.key} className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Input
                    aria-label="Hidden table"
                    placeholder="schema.table or table"
                    value={table.name}
                    aria-invalid={Boolean(errors[table.key])}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className="font-mono"
                    onChange={(event) => setHiddenTable(table.key, event.target.value)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Remove hidden table"
                    onClick={() =>
                      onChange({
                        ...value,
                        hiddenTables: value.hiddenTables.filter((item) => item.key !== table.key),
                      })
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
                {errors[table.key] && (
                  <p role="alert" className="text-ui-sm text-danger">
                    {errors[table.key]}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {errors.hiddenTables && (
          <p role="alert" className="text-ui-sm text-danger">
            {errors.hiddenTables}
          </p>
        )}
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-1"
            disabled={value.hiddenTables.length >= MAX_HIDDEN_TABLES}
            onClick={() =>
              onChange({
                ...value,
                hiddenTables: [...value.hiddenTables, { key: newTableKey(), name: "" }],
              })
            }
          >
            <Plus data-icon="inline-start" />
            Add table
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-ui-sm font-medium">Built-in rules</h3>
          {changedCategories > 0 && (
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={() => onChange({ ...value, categoryActions: {} })}
            >
              Reset all to {MODE_TITLES[value.mode]} defaults
            </Button>
          )}
        </div>
        <p className="text-ui-sm text-muted-foreground">
          Always on. Columns are matched by name in every table, and values are scanned inside other
          columns too. The action comes from the privacy mode unless you change it here.
        </p>
        <ul className="mt-1 divide-y divide-border rounded-md border border-border">
          {PII_CATEGORIES.map((category) => {
            const action = effectiveCategoryAction(value, category);
            const modeDefault = MODE_CATEGORY_DEFAULTS[value.mode][category];
            const overridden = value.categoryActions[category] !== undefined;
            const examples = CATEGORY_EXAMPLES[category];
            return (
              <li
                key={category}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 basis-64">
                  <p className="flex items-center gap-2 text-ui-sm font-medium">
                    {CATEGORY_LABELS[category]}
                    {overridden ? (
                      <Badge variant="outline">Changed</Badge>
                    ) : (
                      <span className="text-ui-xs font-normal text-muted-foreground">Default</span>
                    )}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-1 text-ui-xs text-muted-foreground">
                    <span>Columns like</span>
                    {examples.columns.map((column) => (
                      <code
                        key={column}
                        className="rounded bg-muted px-1 py-px font-mono text-foreground/80"
                      >
                        {column}
                      </code>
                    ))}
                  </p>
                  <p className="mt-0.5 text-ui-xs text-muted-foreground">
                    {examples.values
                      ? `Values like ${examples.values}`
                      : "Matched by column name only; add a column rule for other columns."}
                  </p>
                </div>
                <span className="flex items-center gap-2">
                  {overridden && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      title={`${MODE_TITLES[value.mode]} default: ${ACTION_LABELS[modeDefault]}`}
                      onClick={() => onChange(withCategoryAction(value, category, modeDefault))}
                    >
                      Reset
                    </Button>
                  )}
                  <SegmentedControl
                    ariaLabel={`Action for ${CATEGORY_LABELS[category]}`}
                    value={action}
                    options={ACTION_OPTIONS}
                    onChange={(next) => onChange(withCategoryAction(value, category, next))}
                  />
                </span>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="flex flex-col gap-1">
        <h3 className="text-ui-sm font-medium">Column rules</h3>
        <p className="text-ui-sm text-muted-foreground">
          Rules apply to every connection. Table names match in every connection; use schema.table
          to target one schema. Leave table empty to match the column everywhere. For JSON or
          MongoDB fields use a dotted path, e.g. <code>profile.email</code>.
        </p>
        {value.columnRules.length === 0 && (
          <p className="text-ui-sm text-muted-foreground">No column rules.</p>
        )}
        {value.columnRules.length > 0 && (
          <ul className="mt-1 flex flex-col gap-2">
            {value.columnRules.map((rule) => (
              <li key={rule.key} className="flex flex-col gap-1">
                <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem_auto]">
                  <Input
                    aria-label="Table"
                    placeholder="Any table"
                    value={rule.table}
                    aria-invalid={Boolean(errors[rule.key])}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className="font-mono"
                    onChange={(event) => setRule(rule.key, { table: event.target.value })}
                  />
                  <Input
                    aria-label="Column"
                    placeholder="column"
                    value={rule.column}
                    aria-invalid={Boolean(errors[rule.key])}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className="font-mono"
                    onChange={(event) => setRule(rule.key, { column: event.target.value })}
                  />
                  <Select
                    value={rule.action}
                    onValueChange={(next) => {
                      if (next) setRule(rule.key, { action: next as ColumnAction });
                    }}
                  >
                    <SelectTrigger className="w-full" aria-label="Action">
                      <SelectValue>{(next: ColumnAction) => ACTION_LABELS[next]}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {ACTION_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Remove rule"
                    onClick={() =>
                      onChange({
                        ...value,
                        columnRules: value.columnRules.filter((item) => item.key !== rule.key),
                      })
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
                {errors[rule.key] && (
                  <p role="alert" className="text-ui-sm text-danger">
                    {errors[rule.key]}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {errors.columnRules && (
          <p role="alert" className="text-ui-sm text-danger">
            {errors.columnRules}
          </p>
        )}
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-1"
            disabled={value.columnRules.length >= MAX_COLUMN_RULES}
            onClick={() =>
              onChange({
                ...value,
                columnRules: [
                  ...value.columnRules,
                  { key: newRuleKey(), table: "", column: "", action: "block" },
                ],
              })
            }
          >
            <Plus data-icon="inline-start" />
            Add rule
          </Button>
        </div>
        <div className="mt-2 flex items-center justify-between gap-4 rounded-md border border-border px-3 py-2">
          <span className="flex flex-col gap-0.5">
            <span className="text-ui-sm font-medium">Restrict masked columns</span>
            <span className="text-ui-sm text-muted-foreground">
              AI clients can read masked and hashed columns but cannot filter, join, sort or compute
              on them, which would reveal the original values.
            </span>
          </span>
          <Switch
            checked={value.restrictMaskedColumns}
            onCheckedChange={(restrictMaskedColumns) =>
              onChange({ ...value, restrictMaskedColumns })
            }
            aria-label="Restrict masked columns"
          />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h3 className="text-ui-sm font-medium">Limits</h3>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onChange({ ...value, limits: defaultPrivacyDraft().limits })}
          >
            Reset to defaults
          </Button>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field
            label="Max rows per query (rows)"
            description="AI clients cannot request more."
            error={errors.maxRows}
          >
            <NumberInput
              value={value.limits.maxRows}
              min={LIMIT_BOUNDS.maxRows.min}
              max={LIMIT_BOUNDS.maxRows.max}
              onChange={(next) => setLimit("maxRows", next)}
            />
          </Field>
          <Field
            label="Max response size (KB)"
            description="Rows past this size are dropped."
            error={errors.maxResponseKb}
          >
            <NumberInput
              value={value.limits.maxResponseKb}
              min={RESPONSE_KB_BOUNDS.min}
              max={RESPONSE_KB_BOUNDS.max}
              step={64}
              onChange={(next) => setLimit("maxResponseKb", next)}
            />
          </Field>
          <Field
            label="Query timeout (seconds)"
            description="Longer queries are cancelled."
            error={errors.timeoutSeconds}
          >
            <NumberInput
              value={value.limits.timeoutSeconds}
              min={TIMEOUT_SECONDS_BOUNDS.min}
              max={TIMEOUT_SECONDS_BOUNDS.max}
              onChange={(next) => setLimit("timeoutSeconds", next)}
            />
          </Field>
        </div>
      </div>

      <ConfirmDialog
        open={confirmFull}
        onOpenChange={setConfirmFull}
        title="Give AI clients full access?"
        description="Full mode returns original values, including emails, phone numbers, passwords and tokens, to every AI client connected to DB MCP. Your column rules still apply."
        confirmLabel="Use Full mode"
        cancelLabel="Keep current mode"
        onConfirm={() => {
          setConfirmFull(false);
          onChange(withMode(value, "full"));
        }}
      />
    </div>
  );
}
