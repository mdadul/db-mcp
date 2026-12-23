export const DEFAULT_PORT = 4080;

/**
 * The HTTP port from the PORT environment variable. Unset or blank uses the default. Anything else
 * must be a whole number from 1 to 65535; a bad value is refused rather than becoming port 0, which
 * would let the OS pick a port the desktop shell cannot find.
 */
export function parsePort(value: string | undefined): number {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return DEFAULT_PORT;
  const port = Number(trimmed);
  if (!/^\d+$/.test(trimmed) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, got "${value}".`);
  }
  return port;
}
