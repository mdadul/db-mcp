import { Save } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/Dialog";
import { Field } from "@/components/ui/Field";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/Select";
import {
  TOKEN_GROUPS,
  copyVariants,
  findInvalidColors,
  resolveEditMode,
  tokenLabel,
  uniqueThemeId,
  type ThemeVariants,
} from "@/features/appearance/lib/themeDraft";
import { contrastFailures, type ContrastFinding } from "@/theme/contrast";
import {
  THEME_NAME_MAX_LENGTH,
  cssColorSchema,
  supportedModes,
  themeSchema,
  type SemanticToken,
  type ThemeDefinition,
  type ThemeMode,
  type ThemeVariant,
} from "@/theme/schema";

import { ContrastNotice } from "./ThemeNotices";
import { ThemePreview } from "./ThemePreview";

/** Caps how many invalid colors the alert lists before summarizing the rest. */
const MAX_LISTED_COLORS = 6;

export interface ThemeBuilderDialogProps {
  /** Every theme the user can start from: built-in themes and installed custom themes. */
  themes: readonly ThemeDefinition[];
  /** The installed custom theme being edited. Omit to create a new theme. */
  editing?: ThemeDefinition;
  /** Theme whose colors seed a new theme. */
  startFrom: ThemeDefinition;
  /** Variant shown first. */
  initialMode: ThemeMode;
  onSave: (theme: ThemeDefinition) => Promise<void>;
  onClose: () => void;
}

/** Color editor for custom themes. Chart and syntax colors are inherited from the base theme. */
export function ThemeBuilderDialog({
  themes,
  editing,
  startFrom,
  initialMode,
  onSave,
  onClose,
}: ThemeBuilderDialogProps) {
  const [name, setName] = useState(editing?.name ?? "");
  const [baseThemeId, setBaseThemeId] = useState(startFrom.id);
  const [variants, setVariants] = useState<ThemeVariants>(() =>
    editing
      ? { light: editing.variants.light, dark: editing.variants.dark }
      : copyVariants(startFrom),
  );
  const [mode, setMode] = useState<ThemeMode>(initialMode);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const baseTheme = editing ?? themes.find((item) => item.id === baseThemeId) ?? startFrom;
  const modes = supportedModes({ variants });
  const activeMode = resolveEditMode(variants, mode);
  const activeVariant = variants[activeMode];
  const trimmedName = name.trim();
  const themeId = editing?.id ?? uniqueThemeId(trimmedName, new Set(themes.map((item) => item.id)));

  const draft = themeSchema.safeParse({
    id: themeId,
    name: trimmedName,
    version: 1,
    allowsAccent: baseTheme.allowsAccent,
    variants,
  });
  const theme = draft.success ? draft.data : undefined;
  const invalidColors = findInvalidColors(variants);
  const contrastIssues = theme ? contrastFailures(theme) : [];

  const updateToken = (token: SemanticToken, value: string) =>
    setVariants((current) => {
      const target = current[activeMode];
      if (!target) return current;
      return {
        ...current,
        [activeMode]: { ...target, tokens: { ...target.tokens, [token]: value } },
      };
    });

  const chooseBase = (nextId: string) => {
    const base = themes.find((item) => item.id === nextId);
    if (!base) return;
    setBaseThemeId(nextId);
    setVariants(copyVariants(base));
  };

  const save = async () => {
    if (!theme) return;
    setSaving(true);
    setSaveError("");
    try {
      await onSave(theme);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save theme");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-[880px] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit ${editing.name}` : "Create a theme"}</DialogTitle>
          <DialogDescription>
            {editing
              ? "Changes replace this theme's colors. Saved themes stay on this device."
              : `Colors start from ${baseTheme.name}. The preview updates as you change them. Saved themes stay on this device.`}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_260px]">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label="Name"
                description={
                  trimmedName ? `Saved as ${themeId}.` : "Give the theme a name to save it."
                }
              >
                <Input
                  value={name}
                  maxLength={THEME_NAME_MAX_LENGTH}
                  placeholder="My theme"
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              {!editing && (
                <div className="flex min-w-0 flex-col gap-1">
                  <p className="text-ui-sm font-medium">Start from</p>
                  <Select value={baseThemeId} onValueChange={(value) => value && chooseBase(value)}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {themes.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          {item.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-ui-xs text-muted-foreground">
                    Choosing a base replaces the colors you have entered.
                  </p>
                </div>
              )}
            </div>
            {modes.length > 1 && (
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-ui-sm font-medium">Variant</p>
                  <p className="text-ui-xs text-muted-foreground">
                    Light and dark colors are saved together.
                  </p>
                </div>
                <SegmentedControl
                  value={activeMode}
                  ariaLabel="Variant to edit"
                  onChange={setMode}
                  options={modes.map((item) => ({ value: item, label: item }))}
                />
              </div>
            )}
            {activeVariant && <TokenEditor variant={activeVariant} onChange={updateToken} />}
          </div>
          <aside className="flex min-w-0 flex-col gap-3 md:sticky md:top-0 md:self-start">
            <p className="text-ui-sm font-medium capitalize">Preview · {activeMode}</p>
            {activeVariant && <ThemePreview variant={activeVariant} />}
            <DraftNotices
              invalidColors={invalidColors}
              contrastIssues={contrastIssues}
              valid={Boolean(theme)}
            />
          </aside>
        </div>
        {saveError && (
          <p role="alert" className="text-ui-xs text-danger">
            {saveError}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!theme || saving} onClick={() => void save()}>
            <Save data-icon="inline-start" />
            {saving ? "Saving…" : editing ? "Save changes" : "Create theme"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TokenEditor({
  variant,
  onChange,
}: {
  variant: ThemeVariant;
  onChange: (token: SemanticToken, value: string) => void;
}) {
  return (
    <>
      {TOKEN_GROUPS.map((group) => (
        <section key={group.title} className="flex flex-col gap-2">
          <h3 className="text-ui-sm font-semibold">{group.title}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {group.tokens.map((token) => (
              <TokenField
                key={token}
                token={token}
                value={variant.tokens[token]}
                onChange={(value) => onChange(token, value)}
              />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

/** Blocking color errors take priority over contrast warnings, which need a valid draft. */
function DraftNotices({
  invalidColors,
  contrastIssues,
  valid,
}: {
  invalidColors: string[];
  contrastIssues: ContrastFinding[];
  valid: boolean;
}) {
  if (invalidColors.length > 0) {
    return (
      <div
        role="alert"
        className="rounded-md border border-danger/30 bg-danger-subtle px-3 py-2 text-ui-xs text-danger"
      >
        <p className="font-medium">Fix these colors to save:</p>
        <p>{invalidColors.slice(0, MAX_LISTED_COLORS).join(", ")}</p>
        <p>Use a CSS color such as #1e1e2e, rgb(), hsl() or oklch().</p>
      </div>
    );
  }
  if (valid) return <ContrastNotice failures={contrastIssues} />;
  return null;
}

function TokenField({
  token,
  value,
  onChange,
}: {
  token: SemanticToken;
  value: string;
  onChange: (value: string) => void;
}) {
  const label = tokenLabel(token);
  const inputId = `theme-token-${token}`;
  const valid = cssColorSchema.safeParse(value).success;
  const isHex = /^#[\da-f]{6}$/i.test(value);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={inputId} className="text-ui-xs font-medium text-muted-foreground">
        {label}
      </label>
      <div className="flex items-center gap-2">
        {isHex ? (
          <input
            type="color"
            aria-label={`${label} color picker`}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            className="size-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5"
          />
        ) : (
          <span
            aria-hidden="true"
            className="size-8 shrink-0 rounded border border-border"
            style={{ background: valid ? value : undefined }}
          />
        )}
        <Input
          id={inputId}
          value={value}
          spellCheck={false}
          aria-invalid={!valid}
          onChange={(event) => onChange(event.target.value)}
          className="h-8 min-w-0 font-mono text-ui-xs"
        />
      </div>
    </div>
  );
}
