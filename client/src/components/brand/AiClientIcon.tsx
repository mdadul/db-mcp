/** Brand marks in /public/ai-clients. Monochrome marks are black and inverted in dark mode. */
const AI_CLIENT_ICONS: Record<string, { file: string; monochrome: boolean }> = {
  "claude-desktop": { file: "claude.svg", monochrome: false },
  "claude-code": { file: "claude-code.svg", monochrome: false },
  cursor: { file: "cursor.svg", monochrome: true },
  vscode: { file: "vscode.svg", monochrome: false },
  copilot: { file: "copilot.svg", monochrome: true },
  windsurf: { file: "windsurf.svg", monochrome: true },
  "lm-studio": { file: "lmstudio.svg", monochrome: true },
  opencode: { file: "opencode.svg", monochrome: true },
  codex: { file: "codex.svg", monochrome: false },
  "gemini-cli": { file: "gemini-cli.svg", monochrome: false },
  zed: { file: "zed.svg", monochrome: true },
  cline: { file: "cline.svg", monochrome: true },
  "roo-code": { file: "roo-code.svg", monochrome: true },
  "kilo-code": { file: "kilo-code.svg", monochrome: true },
  goose: { file: "goose.svg", monochrome: true },
  kiro: { file: "kiro.svg", monochrome: false },
  junie: { file: "junie.svg", monochrome: false },
  trae: { file: "trae.svg", monochrome: false },
};

/** Icon for an AI client. `id` is an installer id or a known MCP client id; unknown ids show initials. */
export function AiClientIcon({
  id,
  name,
  className = "size-5",
}: {
  id: string | null;
  name: string;
  className?: string;
}) {
  const icon = id && Object.hasOwn(AI_CLIENT_ICONS, id) ? AI_CLIENT_ICONS[id] : undefined;
  if (!icon) {
    const initials = name
      .split(/[\s_-]+/)
      .map((part) => part[0])
      .slice(0, 2)
      .join("")
      .toUpperCase();
    return (
      <span
        role="img"
        aria-label={name}
        title={name}
        className={`inline-flex shrink-0 items-center justify-center rounded bg-muted text-[10px] font-semibold leading-none text-muted-foreground ${className}`}
      >
        {initials || "?"}
      </span>
    );
  }
  return (
    <img
      src={`/ai-clients/${icon.file}`}
      alt={name}
      title={name}
      draggable={false}
      className={`shrink-0 object-contain ${icon.monochrome ? "dark:invert" : ""} ${className}`}
    />
  );
}
