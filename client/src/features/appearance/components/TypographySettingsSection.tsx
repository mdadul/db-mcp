import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/Select";
import { SettingsGroup } from "@/components/ui/SettingsGroup";
import { Switch } from "@/components/ui/Switch";
import { useUpdateAppearance } from "@/features/appearance/hooks/useThemeCatalog";
import { useSettings } from "@/platform/hooks";
import type { AppSettings } from "@/platform/types";
import { CODE_FONT_SIZES, INTERFACE_FONT_SIZES } from "@/platform/types";
import { preloadFontPickerPreviews } from "@/theme/runtime";

const UI_FONTS: {
  value: AppSettings["uiFont"];
  label: string;
  family: string;
  ligatures: boolean;
}[] = [
  { value: "system", label: "System", family: "var(--system-font-stack)", ligatures: false },
  { value: "inter", label: "Inter", family: '"Inter Variable", sans-serif', ligatures: false },
  {
    value: "ibm-plex-sans",
    label: "IBM Plex Sans",
    family: '"IBM Plex Sans", sans-serif',
    ligatures: false,
  },
  {
    value: "source-sans-3",
    label: "Source Sans 3",
    family: '"Source Sans 3 Variable", sans-serif',
    ligatures: false,
  },
  {
    value: "atkinson-hyperlegible",
    label: "Atkinson Hyperlegible Next",
    family: '"Atkinson Hyperlegible Next Variable", sans-serif',
    ligatures: false,
  },
  { value: "custom", label: "Custom…", family: "var(--font-ui)", ligatures: false },
];
const CODE_FONTS: {
  value: AppSettings["codeFont"];
  label: string;
  family: string;
  ligatures: boolean;
}[] = [
  {
    value: "system-mono",
    label: "System Mono",
    family: "var(--system-mono-stack)",
    ligatures: false,
  },
  {
    value: "jetbrains-mono",
    label: "JetBrains Mono",
    family: '"JetBrains Mono Variable", monospace',
    ligatures: true,
  },
  {
    value: "fira-code",
    label: "Fira Code",
    family: '"Fira Code Variable", monospace',
    ligatures: true,
  },
  {
    value: "ibm-plex-mono",
    label: "IBM Plex Mono",
    family: '"IBM Plex Mono", monospace',
    ligatures: false,
  },
  {
    value: "source-code-pro",
    label: "Source Code Pro",
    family: '"Source Code Pro Variable", monospace',
    ligatures: false,
  },
  { value: "custom", label: "Custom…", family: "var(--font-mono)", ligatures: false },
];

/** Interface and code fonts, sizes, ligatures, and a live sample. */
export function TypographySettingsSection() {
  const { data: settings } = useSettings();
  const update = useUpdateAppearance();
  const [uiFontNotInstalled, setUiFontNotInstalled] = useState(false);
  const [codeFontNotInstalled, setCodeFontNotInstalled] = useState(false);
  const [previewFontsLoaded, setPreviewFontsLoaded] = useState(false);
  const loadFontPreviewsOnce = (open: boolean) => {
    if (open && !previewFontsLoaded) {
      setPreviewFontsLoaded(true);
      preloadFontPickerPreviews();
    }
  };
  const codeFont = CODE_FONTS.find((font) => font.value === settings?.codeFont);

  return (
    <SettingsGroup className="mb-3">
      <div className="border-b border-border p-3.5">
        <h3 className="text-ui-title font-medium">Text</h3>
        <p className="mt-1 text-ui-sm text-muted-foreground">
          Choose interface and code fonts and sizes.
        </p>
      </div>
      <div className="grid gap-3 p-3.5 sm:grid-cols-2">
        <Field label="Interface font" description="Applies to menus, forms and tables.">
          <Select
            value={settings?.uiFont ?? "system"}
            onOpenChange={loadFontPreviewsOnce}
            onValueChange={(value) => value && update({ uiFont: value as AppSettings["uiFont"] })}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {UI_FONTS.map((font) => (
                <SelectItem key={font.value} value={font.value}>
                  <span style={{ fontFamily: font.family }}>{font.label}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {settings?.uiFont === "custom" && (
          <Field
            label="Custom interface font"
            description="Enter an installed font name, such as Avenir Next."
            error={
              settings.uiFontCustom && uiFontNotInstalled
                ? "Not installed on this computer — using the system font"
                : undefined
            }
          >
            <Input
              value={settings.uiFontCustom}
              maxLength={64}
              pattern="[A-Za-z0-9 _-]*"
              onChange={(event) => {
                setUiFontNotInstalled(false);
                update({ uiFontCustom: event.target.value });
              }}
              onBlur={(event) =>
                setUiFontNotInstalled(
                  Boolean(event.currentTarget.value) &&
                    !fontIsInstalled(event.currentTarget.value, "sans-serif"),
                )
              }
              placeholder="Font name"
            />
          </Field>
        )}
        <Field
          label="Interface size"
          description="Applies everywhere. Press ⌘+ or ⌘− anywhere to adjust."
        >
          <div className="flex items-center gap-2">
            <Input
              type="range"
              min={12}
              max={18}
              step={1}
              value={settings?.fontSize ?? 14}
              aria-label="Interface font size"
              onChange={(event) => {
                const fontSize = INTERFACE_FONT_SIZES.find(
                  (size) => size === Number(event.target.value),
                );
                if (fontSize !== undefined) update({ fontSize });
              }}
            />
            <output className="w-12 text-right text-ui tabular-nums">
              {settings?.fontSize ?? 14} px
            </output>
            <Button variant="outline" size="sm" onClick={() => update({ fontSize: 14 })}>
              Reset
            </Button>
          </div>
        </Field>
        <Field
          label="Code font"
          description="Used by the SQL editor, tables, code blocks and logs."
        >
          <Select
            value={settings?.codeFont ?? "system-mono"}
            onOpenChange={loadFontPreviewsOnce}
            onValueChange={(value) =>
              value && update({ codeFont: value as AppSettings["codeFont"] })
            }
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CODE_FONTS.map((font) => (
                <SelectItem key={font.value} value={font.value}>
                  <span style={{ fontFamily: font.family }}>{font.label}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {settings?.codeFont === "custom" && (
          <Field
            label="Custom code font"
            description="Enter an installed monospaced font name, such as Menlo."
            error={
              settings.codeFontCustom && codeFontNotInstalled
                ? "Not installed on this computer — using the system font"
                : undefined
            }
          >
            <Input
              value={settings.codeFontCustom}
              maxLength={64}
              pattern="[A-Za-z0-9 _-]*"
              onChange={(event) => {
                setCodeFontNotInstalled(false);
                update({ codeFontCustom: event.target.value });
              }}
              onBlur={(event) =>
                setCodeFontNotInstalled(
                  Boolean(event.currentTarget.value) &&
                    !fontIsInstalled(event.currentTarget.value, "monospace"),
                )
              }
              placeholder="Font name"
            />
          </Field>
        )}
        <Field label="Code size">
          <div className="flex items-center gap-2">
            <Input
              type="range"
              min={11}
              max={20}
              step={1}
              value={settings?.codeFontSize ?? 13}
              aria-label="Code font size"
              onChange={(event) => {
                const codeFontSize = CODE_FONT_SIZES.find(
                  (size) => size === Number(event.target.value),
                );
                if (codeFontSize !== undefined) update({ codeFontSize });
              }}
            />
            <output className="w-12 text-right text-ui tabular-nums">
              {settings?.codeFontSize ?? 13} px
            </output>
          </div>
        </Field>
        <Field
          label="Ligatures"
          description={
            codeFont?.ligatures
              ? "Renders programming operators as combined symbols."
              : "This font does not support programming ligatures."
          }
        >
          <Switch
            checked={settings?.codeLigatures ?? false}
            disabled={!codeFont?.ligatures}
            onCheckedChange={(codeLigatures) => update({ codeLigatures })}
            aria-label="Code ligatures"
          />
        </Field>
      </div>
      <TypographySample />
    </SettingsGroup>
  );
}

/** Sample text, caption, and table that show the selected fonts and sizes together. */
function TypographySample() {
  return (
    <div
      className="mx-3.5 mb-3.5 rounded-md border border-border bg-background p-3.5"
      style={{ fontFamily: "var(--font-ui)", fontSize: "var(--font-size-base)" }}
      aria-label="Text preview"
    >
      <h4 className="text-ui-heading font-semibold">A readable database workspace</h4>
      <p className="mt-2 text-ui">
        Preview how interface text, helper copy and code look with your selected settings.
      </p>
      <p className="mt-1 text-ui-xs text-muted-foreground">Muted caption · helper text preview</p>
      <div className="mt-3 overflow-hidden rounded border border-border text-ui">
        <div className="grid grid-cols-3 bg-muted px-2 py-1 text-ui-sm font-medium">
          <span>Table</span>
          <span>Rows</span>
          <span>Status</span>
        </div>
        {[
          ["customers", "1,204", "Ready"],
          ["orders", "8,912", "Ready"],
          ["events", "42,081", "Read-only"],
        ].map((row) => (
          <div key={row[0]} className="grid grid-cols-3 border-t border-border px-2 py-1.5">
            <span>{row[0]}</span>
            <span>{row[1]}</span>
            <span>{row[2]}</span>
          </div>
        ))}
      </div>
      <code className="mt-3 block overflow-x-auto rounded bg-muted p-2 text-code">
        SELECT * FROM customers LIMIT 100;
      </code>
    </div>
  );
}

function fontIsInstalled(name: string, fallback: "sans-serif" | "monospace"): boolean {
  if (!document.fonts.check(`16px "${name}"`)) return false;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return true;
  const sample = "DB MCP 0123456789 WWW iii";
  context.font = `16px "${name}", ${fallback}`;
  const customWidth = context.measureText(sample).width;
  context.font = `16px ${fallback}`;
  return Math.abs(customWidth - context.measureText(sample).width) > 0.1;
}
