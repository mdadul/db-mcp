export const REPO = "https://github.com/mdadul/db-mcp";
export const RELEASES = `${REPO}/releases/latest`;
export const INSTALL = "/install/";
export const ISSUES = `${REPO}/issues`;
export const MCP_URL = "http://127.0.0.1:4080/mcp";

export const databases = [
  { name: "PostgreSQL", img: "/postgre.png", note: "Supabase · Neon · RDS · CockroachDB" },
  { name: "MySQL", img: "/mysql.png", note: "MariaDB · PlanetScale · RDS" },
  { name: "SQLite", img: "/sqlite.webp", note: "Local database files" },
  { name: "Redshift", img: "/redshift.png", note: "Amazon Redshift over SSL" },
  { name: "MongoDB", img: "/mongodb.svg", note: "Atlas · self-hosted · DocumentDB" },
];

/** Brand marks in /public/ai-clients, keyed by client id (the same ids as setupTabs). */
export const CLIENT_MARKS: Record<string, string> = {
  "claude-code": "/ai-clients/claude-code.svg",
  "claude-desktop": "/ai-clients/claude.svg",
  cursor: "/ai-clients/cursor.svg",
  vscode: "/ai-clients/vscode.svg",
  windsurf: "/ai-clients/windsurf.svg",
  "lm-studio": "/ai-clients/lmstudio.svg",
  opencode: "/ai-clients/opencode.svg",
};

/** Single-colour marks (black on paper). They are inverted in dark mode so they stay visible. */
export const MONO_CLIENT_MARKS = new Set(["cursor", "windsurf", "lm-studio", "opencode"]);

export const clients = [
  { id: "claude-code", name: "Claude Code" },
  { id: "claude-desktop", name: "Claude Desktop" },
  { id: "cursor", name: "Cursor" },
  { id: "vscode", name: "VS Code" },
  { id: "windsurf", name: "Windsurf" },
  { id: "lm-studio", name: "LM Studio" },
  { id: "opencode", name: "OpenCode" },
];

export const tools = [
  {
    name: "list_databases",
    desc: "Lists every enabled connection with its database_id, so the agent knows what it can query.",
  },
  {
    name: "get_database_schema",
    desc: "Lists tables, with an optional name filter so large schemas never flood the context window.",
  },
  {
    name: "get_table_schema",
    desc: "Returns columns, types, indexes and foreign keys for one table.",
  },
  {
    name: "execute_read_query",
    desc: "Runs SELECT, EXPLAIN, DESCRIBE or SHOW. Returns row_count and truncated flags. 100 rows by default, 1000 max.",
  },
];

export const setupTabs = [
  {
    id: "claude-code",
    label: "Claude Code",
    file: "terminal",
    code: `claude mcp add --transport http db-mcp ${MCP_URL}`,
  },
  {
    id: "cursor",
    label: "Cursor",
    file: "~/.cursor/mcp.json",
    code: JSON.stringify({ mcpServers: { "db-mcp": { url: MCP_URL } } }, null, 2),
  },
  {
    id: "vscode",
    label: "VS Code",
    file: "mcp.json",
    code: JSON.stringify({ servers: { "db-mcp": { type: "http", url: MCP_URL } } }, null, 2),
  },
  {
    id: "windsurf",
    label: "Windsurf",
    file: "mcp_config.json",
    code: JSON.stringify({ mcpServers: { "db-mcp": { serverUrl: MCP_URL } } }, null, 2),
  },
  {
    id: "opencode",
    label: "OpenCode",
    file: "~/.config/opencode/opencode.json",
    code: JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        mcp: { servers: { "db-mcp": { type: "remote", url: MCP_URL, oauth: false } } },
      },
      null,
      2,
    ),
  },
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    file: "claude_desktop_config.json",
    code: JSON.stringify(
      {
        mcpServers: {
          "db-mcp": {
            command: "/opt/homebrew/bin/npx",
            args: ["-y", "mcp-remote", MCP_URL],
            env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
          },
        },
      },
      null,
      2,
    ),
  },
];

interface FaqItem {
  q: string;
  a: string;
  link?: { href: string; label: string };
  steps?: string[];
}

export const faqs: FaqItem[] = [
  {
    q: "Is my data sent anywhere?",
    a: "Not by DB MCP. It runs on your computer, the MCP endpoint binds to 127.0.0.1 only, and there is no account, cloud service or telemetry. Query results go to the AI client you connected, which handles them like anything else you share with it.",
  },
  {
    q: "Can an agent modify or drop my data?",
    a: "Write statements are rejected before they reach the database. We still recommend a database user with read-only grants, because that is the safeguard you control at the database itself.",
  },
  {
    q: "Which AI tools work with it?",
    a: "Any client that speaks MCP over HTTP. The app writes the config for Claude Desktop, Cursor, VS Code, Windsurf, LM Studio and OpenCode, and shows a snippet for everything else, including Claude Code.",
  },
  {
    q: "Is there a hosted or web version?",
    a: "No, by design. DB MCP is a desktop app for macOS, Windows and Linux so your credentials stay in your OS keychain.",
  },
  {
    q: "Why does my OS warn me on first launch?",
    a: "Current macOS builds are not signed with an Apple Developer ID or notarized, so Gatekeeper may block the first launch. Download only from the official releases page. On Windows, if SmartScreen warns you, choose More info, then Run anyway.",
    link: { href: INSTALL, label: "See the full installation guide" },
    steps: [
      "Choose the DMG for your Mac: Apple silicon or Intel.",
      "Open the DMG, drag DB MCP.app into Applications, then eject the DMG. Launch DB MCP from Applications.",
      "If macOS blocks it, dismiss the warning. Open System Settings → Privacy & Security and scroll to the Security section.",
      "Choose Open Anyway next to the DB MCP message, then confirm Open in the next prompt.",
    ],
  },
  {
    q: "Does the MCP endpoint require authentication?",
    a: "No. Any program running as your OS user can call it, so your user account is the trust boundary. Browser requests are rejected and the Host header is checked to block DNS rebinding.",
  },
];
