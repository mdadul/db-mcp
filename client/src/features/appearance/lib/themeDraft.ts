import {
  cssColorSchema,
  semanticTokens,
  THEME_ID_MAX_LENGTH,
  THEME_MODES,
  type SemanticToken,
  type ThemeDefinition,
  type ThemeMode,
  type ThemeVariant,
} from "@/theme/schema";

export type ThemeVariants = Partial<Record<ThemeMode, ThemeVariant>>;

/** Editor sections. Every semantic token belongs to exactly one group (tested). */
export const TOKEN_GROUPS: readonly { title: string; tokens: readonly SemanticToken[] }[] = [
  {
    title: "Surfaces",
    tokens: ["background", "surface", "surface-raised", "sidebar", "border", "border-strong"],
  },
  { title: "Text", tokens: ["text", "text-muted", "text-subtle"] },
  {
    title: "Accent",
    tokens: ["accent", "accent-hover", "accent-subtle", "accent-foreground", "focus-ring"],
  },
  {
    title: "Status",
    tokens: [
      "success",
      "success-subtle",
      "warning",
      "warning-subtle",
      "danger",
      "danger-subtle",
      "info",
      "info-subtle",
    ],
  },
];

const FALLBACK_THEME_ID = "custom-theme";

/** Both modes of a theme, with a missing mode filled from the other so both can be edited. */
export function copyVariants(theme: ThemeDefinition): ThemeVariants {
  return {
    light: theme.variants.light ?? theme.variants.dark,
    dark: theme.variants.dark ?? theme.variants.light,
  };
}

/** Keeps the requested mode when the draft has it, otherwise switches to the other mode. */
export function resolveEditMode(variants: ThemeVariants, requested: ThemeMode): ThemeMode {
  if (variants[requested]) return requested;
  return requested === "light" ? "dark" : "light";
}

/** Human label for a token, such as "surface-raised" -> "Surface raised". */
export function tokenLabel(token: SemanticToken): string {
  const words = token.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Lists every token whose value is not a CSS color, as "mode token label" strings. */
export function findInvalidColors(variants: ThemeVariants): string[] {
  return THEME_MODES.flatMap((mode) => {
    const variant = variants[mode];
    if (!variant) return [];
    return semanticTokens
      .filter((token) => !cssColorSchema.safeParse(variant.tokens[token]).success)
      .map((token) => `${mode} ${tokenLabel(token).toLowerCase()}`);
  });
}

/** Slugifies a theme name into a valid theme id. Falls back when nothing usable remains. */
export function themeIdFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, THEME_ID_MAX_LENGTH);
  return trimTrailingDashes(slug) || FALLBACK_THEME_ID;
}

/** Theme id for a name, with a numeric suffix when the id is already taken. */
export function uniqueThemeId(name: string, takenIds: ReadonlySet<string>): string {
  const base = themeIdFromName(name);
  let candidate = base;
  for (let suffix = 2; takenIds.has(candidate); suffix += 1) {
    const tail = `-${suffix}`;
    candidate = `${trimTrailingDashes(base.slice(0, THEME_ID_MAX_LENGTH - tail.length))}${tail}`;
  }
  return candidate;
}

function trimTrailingDashes(value: string): string {
  return value.replace(/-+$/, "");
}
