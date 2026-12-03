// Known MCP clients, matched by the name they send in the MCP `initialize` request
// (clientInfo.name) or, when that is unavailable, by their HTTP User-Agent.
// No runtime dependencies, so the desktop UI can import it through the @server alias.

export interface KnownMcpClient {
  /** Stable id. Matches the AI client installer ids where both exist. */
  id: string;
  label: string;
  pattern: RegExp;
}

/** Checked in order, so more specific names come first (Claude Code before Claude). */
export const KNOWN_MCP_CLIENTS: readonly KnownMcpClient[] = [
  { id: "claude-code", label: "Claude Code", pattern: /claude[\s_-]?code|claude-cli/i },
  { id: "claude-desktop", label: "Claude Desktop", pattern: /claude/i },
  { id: "cursor", label: "Cursor", pattern: /cursor/i },
  {
    id: "vscode",
    label: "VS Code (Copilot)",
    pattern: /visual studio code|\bvs ?code\b/i,
  },
  { id: "copilot", label: "GitHub Copilot", pattern: /copilot/i },
  { id: "windsurf", label: "Windsurf", pattern: /windsurf|codeium/i },
  { id: "opencode", label: "OpenCode", pattern: /open[\s_-]?code/i },
  { id: "lm-studio", label: "LM Studio", pattern: /lm[\s_-]?studio/i },
  { id: "codex", label: "Codex", pattern: /codex/i },
  { id: "gemini-cli", label: "Gemini CLI", pattern: /gemini/i },
  { id: "zed", label: "Zed", pattern: /\bzed\b/i },
  { id: "roo-code", label: "Roo Code", pattern: /\broo[\s_-]?(code|cline)?\b/i },
  { id: "kilo-code", label: "Kilo Code", pattern: /kilo[\s_-]?code/i },
  { id: "cline", label: "Cline", pattern: /\bcline\b/i },
  { id: "goose", label: "Goose", pattern: /\bgoose\b/i },
  { id: "kiro", label: "Kiro", pattern: /\bkiro\b/i },
  { id: "junie", label: "Junie", pattern: /junie|jetbrains/i },
  { id: "trae", label: "Trae", pattern: /\btrae\b/i },
  { id: "mcp-inspector", label: "MCP Inspector", pattern: /inspector/i },
];

export interface McpClientSummary {
  /** Known client id, or null when the name matches no known client. */
  id: string | null;
  /** Display name: the known label, else the name the client reported. */
  label: string;
  /** Name the client reported in its initialize request. */
  name: string;
  version: string | null;
}

export function matchKnownClient(text: string): KnownMcpClient | null {
  return KNOWN_MCP_CLIENTS.find((client) => client.pattern.test(text)) ?? null;
}

export function describeMcpClient(
  name: string | null,
  version: string | null = null,
): McpClientSummary | null {
  if (!name) return null;
  const known = matchKnownClient(name);
  return { id: known?.id ?? null, label: known?.label ?? name, name, version };
}
