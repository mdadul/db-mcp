import { useQuery } from "@tanstack/react-query";

import { platform } from "@/platform";
import { themeSchema, type ThemeDefinition } from "@/theme/schema";

export const CUSTOM_THEMES_QUERY_KEY = ["platform", "custom-themes"] as const;

/** Loads installed custom themes. Files that fail to parse or validate are skipped. */
export async function loadCustomThemes(): Promise<ThemeDefinition[]> {
  return (await platform.listCustomThemes()).flatMap((json) => {
    try {
      const result = themeSchema.safeParse(JSON.parse(json));
      return result.success ? [result.data] : [];
    } catch {
      return [];
    }
  });
}

/** Installed custom themes, shared by every consumer through one query. */
export function useCustomThemes() {
  return useQuery({ queryKey: CUSTOM_THEMES_QUERY_KEY, queryFn: loadCustomThemes });
}
