import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { Marked } from "marked";

import { REPO } from "./site";

/**
 * Release notes for the What's new page. The text comes from docs/releases in the repository.
 * A version is shown only when GitHub lists it as published, so a notes file written ahead of
 * a release does not appear on the site before the release exists.
 */
export interface ReleaseNote {
  version: string;
  tag: string;
  publishedAt: string | null;
  url: string;
  prerelease: boolean;
  html: string;
}

interface GitHubRelease {
  tag_name: string;
  published_at: string | null;
  html_url: string;
  prerelease: boolean;
}

// The build runs from the site directory, so the notes live one level up in docs/releases.
const NOTES_DIR = resolve(process.cwd(), "../docs/releases");
const repoPath = new URL(REPO).pathname.slice(1);

// The page's own heading is the version, so each note's top-level heading is dropped and the
// sections under it move down one level.
const markdown = new Marked({
  renderer: {
    heading({ tokens, depth }) {
      const level = Math.min(depth + 1, 6);
      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>\n`;
    },
  },
});

async function fetchPublished(): Promise<Map<string, GitHubRelease> | null> {
  try {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(`https://api.github.com/repos/${repoPath}/releases?per_page=100`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const list = (await res.json()) as GitHubRelease[];
    return new Map(list.map((release) => [release.tag_name, release]));
  } catch {
    return null;
  }
}

/** Newest first, comparing numeric parts: 0.1.10 comes after 0.1.9. */
function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function loadReleaseNotes(): Promise<{ releases: ReleaseNote[]; available: boolean }> {
  const published = await fetchPublished();
  // Without the release list we cannot tell published from planned, so show nothing.
  if (!published) return { releases: [], available: false };

  const releases: ReleaseNote[] = [];
  for (const file of readdirSync(NOTES_DIR)) {
    if (!/^v\d+\.\d+\.\d+\.md$/.test(file)) continue;
    const tag = file.replace(/\.md$/, "");
    const release = published.get(tag);
    if (!release) continue;

    const lines = readFileSync(join(NOTES_DIR, file), "utf8").split("\n");
    const titleAt = lines.findIndex((line) => line.startsWith("# "));
    const body = lines.filter((_, index) => index !== titleAt).join("\n");

    releases.push({
      version: tag.slice(1),
      tag,
      publishedAt: release.published_at,
      url: release.html_url,
      prerelease: release.prerelease,
      html: markdown.parse(body) as string,
    });
  }
  releases.sort((a, b) => compareVersions(b.version, a.version));
  return { releases, available: true };
}
