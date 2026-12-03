import { fetchLatestRelease, type LatestRelease } from "./downloads";

let cached: Promise<LatestRelease> | undefined;

/**
 * Latest release resolved once per build, so the static HTML ships direct installer links.
 * The browser refreshes them at runtime, so a release published after the build still shows.
 * Set GITHUB_TOKEN in CI to avoid the unauthenticated API rate limit.
 */
export function getBuildRelease(): Promise<LatestRelease> {
  cached ??= fetchLatestRelease(import.meta.env.GITHUB_TOKEN);
  return cached;
}
