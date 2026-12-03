import { REPO, RELEASES } from "./site";

/**
 * Installers published by the release workflow (tauri-action). Asset names carry the
 * version, e.g. `DB.MCP_0.1.3_aarch64.dmg`, so each one is matched by pattern against
 * the latest release instead of hard-coding a URL.
 */
export type AssetId =
  | "mac-arm"
  | "mac-intel"
  | "win-exe"
  | "win-msi"
  | "linux-appimage"
  | "linux-deb"
  | "linux-rpm";

export type Platform = "macos" | "windows" | "linux";

const ASSET_PATTERNS: Record<AssetId, RegExp> = {
  "mac-arm": /_aarch64\.dmg$/,
  "mac-intel": /_x64\.dmg$/,
  "win-exe": /-setup\.exe$/,
  "win-msi": /\.msi$/,
  "linux-appimage": /\.AppImage$/,
  "linux-deb": /\.deb$/,
  "linux-rpm": /\.rpm$/,
};

export interface DownloadOption {
  id: AssetId;
  label: string;
  detail: string;
}

export interface PlatformDownloads {
  platform: Platform;
  name: string;
  requirement: string;
  options: DownloadOption[];
}

export const platforms: PlatformDownloads[] = [
  {
    platform: "macos",
    name: "macOS",
    requirement: "Apple silicon or Intel",
    options: [
      { id: "mac-arm", label: "Apple silicon", detail: ".dmg · M1 and later" },
      { id: "mac-intel", label: "Intel", detail: ".dmg · x64" },
    ],
  },
  {
    platform: "windows",
    name: "Windows",
    requirement: "64-bit (x64)",
    options: [
      { id: "win-exe", label: "Installer", detail: ".exe · recommended" },
      { id: "win-msi", label: "MSI package", detail: ".msi · for managed installs" },
    ],
  },
  {
    platform: "linux",
    name: "Linux",
    requirement: "64-bit (x64)",
    options: [
      { id: "linux-appimage", label: "AppImage", detail: "Any distribution" },
      { id: "linux-deb", label: ".deb", detail: "Debian · Ubuntu" },
      { id: "linux-rpm", label: ".rpm", detail: "Fedora · RHEL · openSUSE" },
    ],
  },
];

/** The asset a visitor gets from the one-click button on each platform. */
export const PRIMARY_ASSET: Record<Exclude<Platform, "macos">, AssetId> = {
  windows: "win-exe",
  linux: "linux-appimage",
};

export interface LatestRelease {
  version: string | null;
  urls: Partial<Record<AssetId, string>>;
}

interface GitHubRelease {
  tag_name?: string;
  assets?: { name: string; browser_download_url: string }[];
}

export const LATEST_RELEASE_API = `https://api.github.com/repos/${new URL(REPO).pathname.slice(1)}/releases/latest`;

export function parseRelease(data: GitHubRelease | null): LatestRelease {
  const urls: LatestRelease["urls"] = {};
  for (const asset of data?.assets ?? []) {
    for (const [id, pattern] of Object.entries(ASSET_PATTERNS) as [AssetId, RegExp][]) {
      if (!urls[id] && pattern.test(asset.name)) urls[id] = asset.browser_download_url;
    }
  }
  return { version: data?.tag_name ?? null, urls };
}

/** Fetches the latest published release. Never throws; returns no URLs on failure. */
export async function fetchLatestRelease(token?: string): Promise<LatestRelease> {
  try {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(LATEST_RELEASE_API, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return parseRelease(null);
    return parseRelease((await res.json()) as GitHubRelease);
  } catch {
    return parseRelease(null);
  }
}

/** Direct asset URL when known, else the releases page. */
export const assetHref = (release: LatestRelease, id: AssetId) => release.urls[id] ?? RELEASES;
