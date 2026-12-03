import {
  fetchLatestRelease,
  platforms,
  PRIMARY_ASSET,
  type AssetId,
  type LatestRelease,
  type Platform,
} from "../data/downloads";
import { RELEASES } from "../data/site";

type MacArch = "arm" | "x86" | null;

interface UADataLike {
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
}

function detectPlatform(): Platform | null {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod|Android/i.test(ua)) return null;
  if (/Mac/i.test(ua)) return "macos";
  if (/Windows/i.test(ua)) return "windows";
  if (/Linux|X11/i.test(ua)) return "linux";
  return null;
}

/** Best effort: Chromium reports the CPU architecture, other browsers may expose the GPU. */
async function detectMacArch(): Promise<MacArch> {
  const uaData = (navigator as Navigator & { userAgentData?: UADataLike }).userAgentData;
  try {
    const { architecture } = (await uaData?.getHighEntropyValues?.(["architecture"])) ?? {};
    if (architecture === "arm") return "arm";
    if (architecture === "x86") return "x86";
  } catch {
    // Fall through to the GPU check.
  }
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    const renderer = gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
    if (/Apple M\d/i.test(renderer)) return "arm";
    if (/Intel|AMD|Radeon/i.test(renderer)) return "x86";
  } catch {
    // WebGL unavailable.
  }
  return null;
}

function primaryAsset(platform: Platform, arch: MacArch): AssetId | null {
  if (platform !== "macos") return PRIMARY_ASSET[platform];
  if (arch === "arm") return "mac-arm";
  if (arch === "x86") return "mac-intel";
  return null; // Unknown Mac: send the visitor to the chooser instead of guessing.
}

function applyRelease(release: LatestRelease) {
  document.querySelectorAll<HTMLAnchorElement>("a[data-asset]").forEach((a) => {
    const url = release.urls[a.dataset.asset as AssetId];
    if (url) a.href = url;
  });
  if (release.version) {
    document.querySelectorAll<HTMLElement>("[data-release-version]").forEach((el) => {
      el.hidden = false;
    });
    document.querySelectorAll<HTMLElement>("[data-release-version-text]").forEach((el) => {
      el.textContent = release.version;
    });
  }
}

/** Point the hero and footer buttons at the installer for this visitor's OS. */
function applyPrimary(platform: Platform, asset: AssetId | null) {
  const meta = platforms.find((p) => p.platform === platform);
  if (!meta) return;
  const option = meta.options.find((o) => o.id === asset);
  const href = asset
    ? document.querySelector<HTMLAnchorElement>(`a[data-asset="${asset}"]`)?.href
    : undefined;

  document.querySelectorAll<HTMLAnchorElement>("a[data-download]").forEach((a) => {
    // Never link straight to the releases page from here: the chooser is more useful.
    if (href && href !== RELEASES) a.href = href;
  });
  document.querySelectorAll<HTMLElement>("[data-download-label]").forEach((el) => {
    el.textContent = `Download for ${meta.name}`;
  });
  document.querySelectorAll<HTMLElement>("[data-download-detail]").forEach((el) => {
    el.textContent = option ? `${meta.name} · ${option.label} · ${option.detail}` : "";
    el.hidden = !option;
  });
}

/** Runs once per page from the shared layout. */
export async function initDownloads() {
  const platform = detectPlatform();
  if (platform) {
    document
      .querySelectorAll(`[data-platform="${platform}"]`)
      .forEach((el) => el.classList.add("current"));
  }

  const archPromise: Promise<MacArch> =
    platform === "macos" ? detectMacArch() : Promise.resolve(null);
  const releasePromise = fetchLatestRelease();

  // Use the links baked in at build time first, then refresh from the latest release.
  const arch = await archPromise;
  if (platform) applyPrimary(platform, primaryAsset(platform, arch));

  const release = await releasePromise;
  applyRelease(release);
  if (platform) applyPrimary(platform, primaryAsset(platform, arch));
}

