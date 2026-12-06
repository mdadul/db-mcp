import { Check } from "lucide-react";

import {
  modeCoverageLabel,
  pickThemeVariant,
  type ThemeDefinition,
  type ThemeMode,
} from "@/theme/schema";

import { ThemePreview } from "./ThemePreview";

const ARROW_KEYS = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"];

/** Radio group of theme cards. Arrow keys move and select, as in a native radio group. */
export function ThemeGallery({
  themes,
  currentTheme,
  previewMode,
  onSelect,
}: {
  themes: readonly ThemeDefinition[];
  currentTheme: string;
  previewMode: ThemeMode;
  onSelect: (theme: ThemeDefinition) => void;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/interactive-supports-focus -- WAI-ARIA radio group: focus roves across the child radios (one has tabIndex 0), the group is not a tab stop
    <div
      role="radiogroup"
      aria-label="Theme gallery"
      className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3"
      onKeyDown={(event) => {
        if (!ARROW_KEYS.includes(event.key)) return;
        const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")];
        const index = cards.indexOf(document.activeElement as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
        const next = cards[(index + (forward ? 1 : cards.length - 1)) % cards.length];
        next?.focus();
        next?.click();
      }}
    >
      {themes.map((theme) => {
        const active = theme.id === currentTheme;
        return (
          <button
            key={theme.id}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onSelect(theme)}
            className={`min-w-0 rounded-md border p-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring ${active ? "border-primary bg-accent-subtle" : "border-border hover:border-border-strong hover:bg-muted/40"}`}
          >
            <ThemePreview variant={pickThemeVariant(theme, previewMode)} />
            <span className="mt-2 flex items-center justify-between gap-2">
              <span className="truncate text-ui-sm font-medium">{theme.name}</span>
              {active && <Check aria-hidden="true" className="size-3.5 shrink-0 text-primary" />}
            </span>
            <span className="mt-0.5 block text-ui-xs text-muted-foreground">
              {modeCoverageLabel(theme)}
            </span>
          </button>
        );
      })}
    </div>
  );
}
