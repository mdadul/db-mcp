import assert from "node:assert/strict";
import test from "node:test";

import { forcedMode, modeCoverageLabel, supportedModes, supportsBothModes } from "./schema.ts";
import themeContract from "./theme-contract.json";
import { builtInThemes, getBuiltInTheme } from "./themes.ts";

test("built-in theme ids match the shared contract the desktop backend reads", () => {
  const defined = builtInThemes.map((theme) => theme.id).sort();
  assert.deepEqual(defined, [...themeContract.builtInThemeIds].sort());
});

test("a theme with both modes has no forced mode", () => {
  const both = getBuiltInTheme("default");
  assert.ok(both);
  assert.equal(supportsBothModes(both), true);
  assert.equal(forcedMode(both), undefined);
  assert.equal(modeCoverageLabel(both), "Light & dark");
});

test("a single-mode theme forces its mode", () => {
  const dracula = getBuiltInTheme("dracula");
  assert.ok(dracula?.variants.dark);
  assert.equal(supportsBothModes(dracula), false);
  assert.equal(forcedMode(dracula), "dark");
  assert.deepEqual(supportedModes(dracula), ["dark"]);
  assert.equal(modeCoverageLabel(dracula), "Dark only");
});
