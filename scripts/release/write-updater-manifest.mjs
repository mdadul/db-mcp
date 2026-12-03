#!/usr/bin/env node
// Writes the Tauri updater manifest (latest.json) from the signed installers of a release.
//
// Usage:
//   node scripts/release/write-updater-manifest.mjs \
//     --version 0.1.5 --tag v0.1.5 --repo owner/name \
//     --sig-dir sigs --notes docs/releases/v0.1.5.md --out latest.json
//
// Every platform key the updater can ask for must be present. A missing one fails the run,
// because a partial manifest would silently leave some users without an update.

import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

// Asset name -> the platform keys that point to it. Keys match the manifests published before.
const RULES = [
  { match: /^DB\.MCP_aarch64\.app\.tar\.gz$/, keys: ["darwin-aarch64", "darwin-aarch64-app"] },
  { match: /^DB\.MCP_x64\.app\.tar\.gz$/, keys: ["darwin-x86_64", "darwin-x86_64-app"] },
  { match: /\.msi$/, keys: ["windows-x86_64", "windows-x86_64-msi"] },
  { match: /-setup\.exe$/, keys: ["windows-x86_64-nsis"] },
  { match: /\.AppImage$/, keys: ["linux-x86_64", "linux-x86_64-appimage"] },
  { match: /\.deb$/, keys: ["linux-x86_64-deb"] },
  { match: /\.rpm$/, keys: ["linux-x86_64-rpm"] },
];

function buildPlatforms(signed, repo, tag) {
  const platforms = {};
  for (const { name, signature } of signed) {
    const rule = RULES.find((candidate) => candidate.match.test(name));
    if (!rule) throw new Error(`Signed asset has no platform rule: ${name}`);
    const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
    for (const key of rule.keys) platforms[key] = { signature, url };
  }
  const expected = RULES.flatMap((rule) => rule.keys);
  const missing = expected.filter((key) => !platforms[key]);
  if (missing.length > 0) {
    throw new Error(`Missing signed installers for: ${missing.join(", ")}`);
  }
  return platforms;
}

const { values } = parseArgs({
  options: {
    version: { type: "string" },
    tag: { type: "string" },
    repo: { type: "string" },
    "sig-dir": { type: "string" },
    notes: { type: "string" },
    out: { type: "string" },
  },
});
for (const flag of ["version", "tag", "repo", "sig-dir", "out"]) {
  if (!values[flag]) throw new Error(`--${flag} is required`);
}

const signed = [];
for (const file of (await readdir(values["sig-dir"])).filter((name) => name.endsWith(".sig"))) {
  const signature = (await readFile(join(values["sig-dir"], file), "utf8")).trim();
  signed.push({ name: file.slice(0, -".sig".length), signature });
}

const notes =
  values.notes && existsSync(values.notes) ? await readFile(values.notes, "utf8") : "";
const manifest = {
  version: values.version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: buildPlatforms(signed, values.repo, values.tag),
};
await writeFile(values.out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote ${values.out} with ${Object.keys(manifest.platforms).length} platform entries`);
