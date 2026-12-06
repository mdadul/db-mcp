import assert from "node:assert/strict";
import test from "node:test";

import { semanticTokens, supportedModes } from "@/theme/schema.ts";
import { builtInThemes, getBuiltInTheme } from "@/theme/themes.ts";

import {
  TOKEN_GROUPS,
  copyVariants,
  findInvalidColors,
  resolveEditMode,
  themeIdFromName,
  tokenLabel,
  uniqueThemeId,
  type ThemeVariants,
} from "./themeDraft.ts";

test("themeIdFromName slugifies a name into a valid id", () => {
  assert.equal(themeIdFromName("My Cool  Theme!"), "my-cool-theme");
});

test("themeIdFromName falls back when the name has no usable characters", () => {
  assert.equal(themeIdFromName("!!! ***"), "custom-theme");
  assert.equal(themeIdFromName(""), "custom-theme");
});

test("themeIdFromName caps the id at 40 characters without a trailing dash", () => {
  const id = themeIdFromName(`${"a".repeat(39)} b`);
  assert.equal(id.length, 39);
  assert.ok(!id.endsWith("-"));
});

test("uniqueThemeId adds a numeric suffix when the id is taken", () => {
  const taken = new Set(["default", "default-2"]);
  assert.equal(uniqueThemeId("Default", taken), "default-3");
});

test("uniqueThemeId keeps the id within the 40 character limit when suffixing", () => {
  const name = "a".repeat(60);
  const taken = new Set([themeIdFromName(name)]);
  const id = uniqueThemeId(name, taken);
  assert.ok(id.length <= 40);
  assert.ok(id.endsWith("-2"));
});

test("tokenLabel turns a token into a sentence-case label", () => {
  assert.equal(tokenLabel("surface-raised"), "Surface raised");
  assert.equal(tokenLabel("focus-ring"), "Focus ring");
});

test("copyVariants fills a missing mode from the other mode", () => {
  const dracula = getBuiltInTheme("dracula");
  assert.ok(dracula?.variants.dark);
  const singleMode = { ...dracula, variants: { dark: dracula.variants.dark } };
  const variants = copyVariants(singleMode);
  assert.equal(variants.light, dracula.variants.dark);
  assert.equal(variants.dark, dracula.variants.dark);
});

test("resolveEditMode switches to the other mode when the requested one is missing", () => {
  const variants: ThemeVariants = { dark: builtInThemes[0].variants.dark };
  assert.deepEqual(supportedModes({ variants }), ["dark"]);
  assert.equal(resolveEditMode(variants, "light"), "dark");
  assert.equal(resolveEditMode(variants, "dark"), "dark");
});

test("findInvalidColors reports nothing for a built-in theme", () => {
  const theme = getBuiltInTheme("default");
  assert.ok(theme);
  assert.deepEqual(findInvalidColors(theme.variants), []);
});

test("findInvalidColors names each token that is not a CSS color", () => {
  const theme = getBuiltInTheme("default");
  assert.ok(theme?.variants.dark);
  const dark = {
    ...theme.variants.dark,
    tokens: { ...theme.variants.dark.tokens, text: "blurple" },
  };
  assert.deepEqual(findInvalidColors({ dark }), ["dark text"]);
});

test("every semantic token appears in exactly one editor group", () => {
  const grouped = TOKEN_GROUPS.flatMap((group) => group.tokens);
  assert.deepEqual([...grouped].sort(), [...semanticTokens].sort());
});
