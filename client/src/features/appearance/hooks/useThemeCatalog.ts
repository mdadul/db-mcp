import { useMemo } from "react";
import { toast } from "sonner";

import { useCustomThemes } from "@/features/appearance/hooks/useCustomThemes";
import { platform } from "@/platform";
import { useSettings, useUpdateSettings } from "@/platform/hooks";
import type { AppSettings } from "@/platform/types";
import { resolvePreferredMode } from "@/theme/runtime";
import { forcedMode, type ThemeDefinition } from "@/theme/schema";
import { builtInThemes } from "@/theme/themes";

/** Settings patch that selects an installed theme. Single-mode themes also force their mode. */
export function themePatchFor(theme: ThemeDefinition): Partial<AppSettings> {
  const forced = forcedMode(theme);
  return forced ? { themeId: theme.id, theme: forced } : { themeId: theme.id };
}

/** Saves appearance settings and reports failures as a toast. */
export function useUpdateAppearance() {
  const updateSettings = useUpdateSettings();
  return (patch: Partial<AppSettings>) =>
    updateSettings.mutate(patch, {
      onError: (updateError) => toast.error(updateError.message || "Could not save setting"),
    });
}

/** Built-in and installed themes, the current selection, and the effective light/dark mode. */
export function useThemeCatalog() {
  const { data: settings } = useSettings();
  const customQuery = useCustomThemes();
  const customThemes = useMemo(() => customQuery.data ?? [], [customQuery.data]);
  const themes = useMemo(() => [...builtInThemes, ...customThemes], [customThemes]);
  const currentTheme = themes.some((theme) => theme.id === settings?.themeId)
    ? (settings?.themeId ?? "default")
    : "default";
  const selectedTheme = themes.find((theme) => theme.id === currentTheme) ?? builtInThemes[0];
  const previewMode = resolvePreferredMode(settings?.theme ?? "system");
  return {
    settings,
    customThemes,
    themes,
    currentTheme,
    selectedTheme,
    previewMode,
    refetchCustomThemes: customQuery.refetch,
  };
}

/** Writes a custom theme to disk, refreshes the installed list, and selects it. */
export function useInstallCustomTheme() {
  const customQuery = useCustomThemes();
  const update = useUpdateAppearance();
  return async (theme: ThemeDefinition) => {
    await platform.installCustomTheme(JSON.stringify(theme));
    await customQuery.refetch();
    update(themePatchFor(theme));
  };
}
