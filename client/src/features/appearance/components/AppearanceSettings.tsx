import { CustomThemesSection } from "./CustomThemesSection";
import { ThemeSettingsSection } from "./ThemeSettingsSection";
import { TypographySettingsSection } from "./TypographySettingsSection";

/** Settings > Appearance. Each section owns its own state and reads shared data through hooks. */
export function AppearanceSettings() {
  return (
    <>
      <ThemeSettingsSection />
      <TypographySettingsSection />
      <CustomThemesSection />
    </>
  );
}
