import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { describeMcpClient } from "./clientCatalog.ts";
import {
  clientFromInitialize,
  clientFromUserAgent,
  decodeSessionId,
  encodeSessionId,
} from "./clientIdentity.ts";

test("known clientInfo names map to the right client", () => {
  const cases: [string, string][] = [
    ["claude-code", "claude-code"],
    ["claude-ai", "claude-desktop"],
    ["cursor-vscode", "cursor"],
    ["Visual Studio Code", "vscode"],
    ["Visual Studio Code - Insiders", "vscode"],
    ["github-copilot-developer", "copilot"],
    ["windsurf-client", "windsurf"],
    ["opencode", "opencode"],
    ["codex-mcp-client", "codex"],
    ["gemini-cli-mcp-client", "gemini-cli"],
    ["Zed", "zed"],
    ["Roo Code", "roo-code"],
    ["Cline", "cline"],
  ];
  for (const [name, id] of cases) assert.equal(describeMcpClient(name)?.id, id, name);
  assert.deepEqual(describeMcpClient("my-agent", "0.1"), {
    id: null,
    label: "my-agent",
    name: "my-agent",
    version: "0.1",
  });
  assert.equal(describeMcpClient(null), null);
});

test("the session id round-trips the client and rejects anything else", () => {
  const sessionId = encodeSessionId({ name: "Visual Studio Code", version: "1.106.0" });
  assert.match(sessionId, /^[\x21-\x7e]+$/, "session ids must be visible ASCII");
  assert.deepEqual(decodeSessionId(sessionId), {
    name: "Visual Studio Code",
    version: "1.106.0",
  });
  assert.notEqual(sessionId, encodeSessionId({ name: "Visual Studio Code", version: "1.106.0" }));
  for (const bad of [null, "", "abc", "c1.x.!!!", "c2.x.e30", `c1.x.${"a".repeat(600)}`]) {
    assert.equal(decodeSessionId(bad), null, String(bad));
  }
});

test("client names are cleaned and capped", () => {
  const client = clientFromInitialize({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { clientInfo: { name: `evil\u0000\nname${"x".repeat(100)}`, version: 3 } },
  });
  assert.equal(client?.name.length, 64);
  assert.ok(!client?.name.includes("\u0000") && !client?.name.includes("\n"));
  assert.equal(client?.version, null);
  assert.equal(clientFromInitialize({ method: "tools/list" }), null);
  assert.equal(clientFromInitialize(undefined), null);
});

test("the User-Agent identifies known clients only", () => {
  assert.deepEqual(clientFromUserAgent("claude-code/2.0.14 (cli)"), {
    name: "claude-code",
    version: "2.0.14",
  });
  assert.equal(clientFromUserAgent("node"), null);
  assert.equal(clientFromUserAgent(null), null);
});

test("tool calls and queries are attributed to the client that initialized", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-client-"));
  process.env.DATABASE_PATH = join(directory, "control.sqlite");
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const externalPath = join(directory, "external.sqlite");
  const Database = (await import("better-sqlite3")).default;
  const external = new Database(externalPath);
  external.exec("CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);");
  external.close();

  const { runMigrations } = await import("@server/db/runMigrations.ts");
  await runMigrations();
  const { app } = await import("@server/app.ts");
  const { handleMcpRequest } = await import("./server.ts");
  const { closeAll } = await import("@server/services/connPool.ts");
  const { closeDb, db } = await import("@server/db/client.ts");
  const { queryLogs, toolCalls } = await import("@server/db/schema.ts");
  t.after(async () => {
    await closeAll();
    closeDb();
    await rm(directory, { recursive: true, force: true });
    delete process.env.DATABASE_PATH;
    delete process.env.ENCRYPTION_KEY;
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    handleMcpRequest(
      new Request("http://127.0.0.1:4080/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );

  const initialize = await post({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cursor-vscode", version: "1.0.0" },
    },
  });
  assert.equal(initialize.status, 200);
  const sessionId = initialize.headers.get("mcp-session-id");
  assert.ok(sessionId, "initialize returns a session id");
  assert.equal(
    ((await initialize.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo
      .name,
    "db-mcp",
  );

  const create = await app.request("/api/databases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Items", type: "sqlite", databaseName: externalPath }),
  });
  const { id: databaseId } = (await create.json()) as { id: string };

  const call = (name: string, args: Record<string, unknown>, headers: Record<string, string>) =>
    post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      headers,
    );
  assert.equal((await call("list_databases", {}, { "mcp-session-id": sessionId })).status, 200);
  const query = await call(
    "execute_read_query",
    { database_id: databaseId, query: "SELECT id FROM items" },
    { "mcp-session-id": sessionId },
  );
  assert.equal(query.status, 200);
  // A client that never received a session id falls back to its User-Agent.
  await call("list_databases", {}, { "user-agent": "claude-code/2.0.14" });
  // Unknown clients are logged without a name.
  await call("list_databases", {}, {});

  // Give the fire-and-forget tool call inserts a moment to land.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const tools = await db.select().from(toolCalls);
  assert.deepEqual(
    tools.map((row) => row.clientName).sort(),
    ["claude-code", "cursor-vscode", "cursor-vscode", null].sort(),
  );
  const [logged] = await db.select().from(queryLogs);
  assert.equal(logged?.clientName, "cursor-vscode");
  assert.equal(logged?.clientVersion, "1.0.0");

  const activity = (await (await app.request("/api/activity?client=cursor-vscode")).json()) as {
    items: { client: { id: string; label: string } | null }[];
    total: number;
  };
  assert.equal(activity.total, 3);
  assert.ok(activity.items.every((item) => item.client?.id === "cursor"));
  assert.ok(activity.items.every((item) => item.client?.label === "Cursor"));

  const clients = (await (await app.request("/api/activity/clients")).json()) as {
    clients: { id: string | null; name: string }[];
  };
  assert.deepEqual(clients.clients.map((client) => client.id).sort(), ["claude-code", "cursor"]);

  const csv = await (await app.request("/api/activity/export?client=cursor-vscode")).text();
  assert.match(csv.split("\r\n")[0] ?? "", /,client,/);
  assert.match(csv, /Cursor 1\.0\.0/);

  // The app's own queries are not attributed to an AI client.
  await app.request(`/api/databases/${databaseId}/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "SELECT id FROM items" }),
  });
  const appItems = (await (await app.request("/api/activity?source=app")).json()) as {
    items: { client: unknown }[];
  };
  assert.ok(appItems.items.length > 0);
  assert.ok(appItems.items.every((item) => item.client === null));
});
