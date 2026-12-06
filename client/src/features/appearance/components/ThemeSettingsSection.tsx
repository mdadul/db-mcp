import { Check, Clipboard } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { SettingRow } from "@/components/ui/SettingRow";
import { SettingsGroup } from "@/components/ui/SettingsGroup";
import {
  themePatchFor,
  useThemeCatalog,
  useUpdateAppearance,
} from "@/features/appearance/hooks/useThemeCatalog";
import type { AppSettings } from "@/platform/types";
import { modeCoverageLabel, supportsBothModes, type ThemeDefinition } from "@/theme/schema";

import { ThemeGallery } from "./ThemeGallery";

const ACCENTS: readonly { value: AppSettings["accent"]; label: string }[] = [
  { value: "blue", label: "Blue" },
  { value: "violet", label: "Violet" },
  { value: "green", label: "Green" },
  { value: "orange", label: "Orange" },
  { value: "pink", label: "Pink" },
  { value: "graphite", label: "Graphite" },
];

/** Color mode, theme gallery, accent color, and density. */
export function ThemeSettingsSection() {
  const { settings, themes, currentTheme, selectedTheme, previewMode } = useThemeCatalog();
  const update = useUpdateAppearance();
  const accentAllowed = selectedTheme.allowsAccent;

  const selectTheme = (theme: ThemeDefinition) => update(themePatchFor(theme));
  const copyTheme = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(selectedTheme, null, 2));
      toast.success("Theme JSON copied");
    } catch {
      toast.error("Could not copy theme JSON");
    }
  };

  return (
    <SettingsGroup className="mb-3">
      <SettingRow
        title="Mode"
        description="System follows your computer's appearance setting. Single-mode themes force their supported mode."
        control={
          supportsBothModes(selectedTheme) ? (
            <SegmentedControl
              value={settings?.theme ?? "system"}
              ariaLabel="Color mode"
              onChange={(theme) => update({ theme })}
              options={[
                { value: "system", label: "System" },
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
            />
          ) : (
            <span className="text-ui-sm text-muted-foreground">
              {modeCoverageLabel(selectedTheme)}
            </span>
          )
        }
      />
      <div className="border-t border-border p-3.5">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div>
            <p className="text-ui font-medium">Theme</p>
            <p className="mt-0.5 text-ui-sm text-muted-foreground">
              Choose a palette for the whole interface.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void copyTheme()}>
            <Clipboard data-icon="inline-start" />
            Copy current theme JSON
          </Button>
        </div>
        <ThemeGallery
          themes={themes}
          currentTheme={currentTheme}
          previewMode={previewMode}
          onSelect={selectTheme}
        />
      </div>
      <SettingRow
        title="Accent color"
        description={
          accentAllowed
            ? "Used for selected items, focus rings, and primary actions."
            : "This theme defines its own accent color."
        }
        disabled={!accentAllowed}
        control={
          <div role="group" aria-label="Accent color" className="flex items-center gap-1">
            {ACCENTS.map((accent) => (
              <button
                key={accent.value}
                type="button"
                aria-label={`${accent.label} accent color`}
                aria-pressed={(settings?.accent ?? "blue") === accent.value}
                disabled={!accentAllowed || !settings}
                title={accentAllowed ? accent.label : "This theme does not allow accent overrides"}
                onClick={() => update({ accent: accent.value })}
                className={`accent-swatch accent-swatch-${accent.value} flex size-7 items-center justify-center rounded-full border border-transparent text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40`}
              >
                {settings?.accent === accent.value ? (
                  <Check className="size-3.5" />
                ) : (
                  <span className="sr-only">{accent.label}</span>
                )}
              </button>
            ))}
          </div>
        }
      />
      <SettingRow
        title="Density"
        description="Adjust control and table-row spacing."
        control={
          <SegmentedControl
            value={settings?.density ?? "default"}
            ariaLabel="Interface density"
            onChange={(density) => update({ density })}
            options={[
              { value: "compact", label: "Compact" },
              { value: "default", label: "Default" },
              { value: "comfortable", label: "Comfortable" },
            ]}
          />
        }
      />
    </SettingsGroup>
  );
}
