import { Palette, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/Button";
import { SettingRow } from "@/components/ui/SettingRow";
import { SettingsGroup } from "@/components/ui/SettingsGroup";
import {
  useInstallCustomTheme,
  useThemeCatalog,
  useUpdateAppearance,
} from "@/features/appearance/hooks/useThemeCatalog";
import { platform } from "@/platform";
import type { ThemeDefinition } from "@/theme/schema";

import { ImportThemeDialog } from "./ImportThemeDialog";
import { ThemeBuilderDialog } from "./ThemeBuilderDialog";

/** Create, import, edit, and delete custom themes. */
export function CustomThemesSection() {
  const { customThemes, themes, currentTheme, selectedTheme, previewMode, refetchCustomThemes } =
    useThemeCatalog();
  const update = useUpdateAppearance();
  const installTheme = useInstallCustomTheme();
  const [importOpen, setImportOpen] = useState(false);
  const [builder, setBuilder] = useState<{ editing?: ThemeDefinition } | null>(null);

  const importAndNotify = async (theme: ThemeDefinition) => {
    await installTheme(theme);
    toast.success(`${theme.name} installed`);
  };
  const saveBuilderTheme = async (theme: ThemeDefinition) => {
    await installTheme(theme);
    setBuilder(null);
    toast.success(`${theme.name} saved`);
  };
  const deleteTheme = async (theme: ThemeDefinition) => {
    try {
      await platform.deleteCustomTheme(theme.id);
      await refetchCustomThemes();
      if (currentTheme === theme.id) update({ themeId: "default" });
      toast.success(`${theme.name} deleted`);
    } catch (deleteError) {
      toast.error(deleteError instanceof Error ? deleteError.message : "Could not delete theme");
    }
  };

  return (
    <>
      <SettingsGroup>
        <SettingRow
          title="Custom themes"
          description="Create a theme with the color editor, or import a version 1 theme JSON document. Theme colors are checked for readable text contrast."
          control={
            <div className="flex items-center gap-2">
              <Button variant="outline" onClick={() => setBuilder({})}>
                <Palette data-icon="inline-start" />
                Create theme…
              </Button>
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                Import theme…
              </Button>
            </div>
          }
        />
        {customThemes.length > 0 && (
          <div className="border-t border-border px-3.5 py-3">
            <p className="mb-2 text-ui-sm font-medium">Installed custom themes</p>
            <div className="flex flex-col gap-1.5">
              {customThemes.map((theme) => (
                <div
                  key={theme.id}
                  className="flex items-center justify-between gap-3 rounded border border-border bg-background px-2.5 py-2"
                >
                  <span className="min-w-0 truncate text-ui-sm">
                    {theme.name}
                    <span className="ml-1.5 text-ui-xs text-muted-foreground">{theme.id}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Edit ${theme.name}`}
                      onClick={() => setBuilder({ editing: theme })}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Delete ${theme.name}`}
                      onClick={() => void deleteTheme(theme)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </SettingsGroup>
      <ImportThemeDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        themes={themes}
        previewMode={previewMode}
        onInstall={importAndNotify}
      />
      {builder && (
        <ThemeBuilderDialog
          key={builder.editing?.id ?? "new"}
          themes={themes}
          editing={builder.editing}
          startFrom={selectedTheme}
          initialMode={previewMode}
          onSave={saveBuilderTheme}
          onClose={() => setBuilder(null)}
        />
      )}
    </>
  );
}
