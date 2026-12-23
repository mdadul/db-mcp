import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, mock, test } from "node:test";

import type { app as appType } from "@server/app.ts";

// Characterization tests: they pin the exact tool responses AI clients receive today, including
// error-shaped results that are reported as successes. Refactors must not change these values.

type Handle = (req: Request) => Promise<Response>;

interface ToolResult {
  isError?: boolean;
  text: string;
  payload: Record<string, unknown>;
}

/** Calls an MCP tool through the real HTTP transport, as an AI client would. */
async function callTool(
  handle: Handle,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const response = await handle(
    new Request("http://127.0.0.1:4080/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  const text = body.result.content[0]!.text;
  return {
    isError: body.result.isError,
    text,
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

let directory: string;
let app: typeof appType;
let handleMcpRequest: Handle;
let peopleId: string;
let brokenId: string;

async function setPolicy(body: Record<string, unknown>): Promise<void> {
  const response = await app.request("/api/privacy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
}

async function createConnection(name: string, databaseName: string): Promise<string> {
  const response = await app.request("/api/databases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, type: "sqlite", databaseName }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { id: string }).id;
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "db-mcp-tool-responses-"));
  process.env.DATABASE_PATH = join(directory, "control.sqlite");
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const externalPath = join(directory, "people.sqlite");
  const Database = (await import("better-sqlite3")).default;
  const external = new Database(externalPath);
  external.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), total REAL);
    INSERT INTO users VALUES (1, 'John', 'john@gmail.com');
  `);
  external.close();

  const { runMigrations } = await import("@server/db/runMigrations.ts");
  await runMigrations();
  ({ app } = await import("@server/app.ts"));
  ({ handleMcpRequest } = await import("@server/mcp/server.ts"));

  peopleId = await createConnection("People", externalPath);
  // The directory does not exist, so opening the database throws before any query runs.
  brokenId = await createConnection("Broken", join(directory, "missing", "gone.sqlite"));
});

after(async () => {
  const { closeAll } = await import("@server/services/connPool.ts");
  const { closeDb } = await import("@server/db/client.ts");
  await closeAll();
  closeDb();
  await rm(directory, { recursive: true, force: true });
  delete process.env.DATABASE_PATH;
  delete process.env.ENCRYPTION_KEY;
});

test("list_databases returns each enabled connection with the fields clients rely on", async () => {
  const result = await callTool(handleMcpRequest, "list_databases", {});
  assert.equal(result.isError, undefined);

  const databases = result.payload.databases as Record<string, unknown>[];
  assert.deepEqual(databases.map((database) => database.name).sort(), ["Broken", "People"]);
  assert.deepEqual(Object.keys(databases[0]!).sort(), [
    "database_id",
    "database_name",
    "environment",
    "name",
    "privacy_mode",
    "service_name",
    "type",
  ]);
  assert.equal(databases.find((d) => d.name === "People")!.privacy_mode, "strict");
  assert.match(result.payload.hint as string, /Use 'database_id' in all other tool calls/);
});

test("get_database_schema lists visible tables with table_names and a next-step hint", async () => {
  const result = await callTool(handleMcpRequest, "get_database_schema", {
    database_id: peopleId,
  });
  assert.equal(result.isError, undefined);
  assert.equal(result.payload.database, "People");
  assert.equal(result.payload.type, "sqlite");
  assert.equal(result.payload.table_count, 2);
  assert.deepEqual(result.payload.table_names, ["orders", "users"]);
  assert.equal(
    result.payload.hint,
    "Use get_table_schema to inspect columns, indexes, and foreign keys for a specific table.",
  );
});

test("get_database_schema marks approximate matches and asks the client to confirm them", async () => {
  const result = await callTool(handleMcpRequest, "get_database_schema", {
    database_id: peopleId,
    filter: "userz orders",
  });
  assert.equal(result.isError, undefined);
  assert.equal(result.payload.table_count, 2);
  assert.deepEqual([...(result.payload.table_names as string[])].sort(), ["orders", "users"]);
  assert.match(result.payload.hint as string, /^Some tables matched approximately/);
});

test("get_database_schema with no match returns an empty list and closest names", async () => {
  const result = await callTool(handleMcpRequest, "get_database_schema", {
    database_id: peopleId,
    filter: "zzzzzzzzzz",
  });
  assert.equal(result.isError, undefined);
  assert.equal(result.payload.table_count, 0);
  assert.deepEqual(result.payload.tables, []);
  assert.equal("table_names" in result.payload, false);
  assert.match(result.payload.hint as string, /^No table matches "zzzzzzzzzz"|^No tables matching/);
});

test("an unknown database_id is reported as an MCP error", async () => {
  const result = await callTool(handleMcpRequest, "get_database_schema", {
    database_id: "does-not-exist",
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.payload, {
    error: 'Database "does-not-exist" not found.',
    hint: "Call list_databases to get valid database_id values.",
  });
});

test("a connection that cannot be opened returns the generic internal failure", async () => {
  const errors = mock.method(console, "error", () => {});
  try {
    const result = await callTool(handleMcpRequest, "get_database_schema", {
      database_id: brokenId,
    });
    assert.equal(result.isError, true);
    assert.deepEqual(result.payload, {
      error: "The request could not be completed.",
      hint: "Check the database_id with list_databases and try again. If it keeps failing, ask the user to test the connection in DB MCP.",
    });
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(errors.mock.calls[0]!.arguments[0], "[MCP] get_database_schema failed");
  } finally {
    errors.mock.restore();
  }
});

test("get_table_schema returns the response keys and protects columns by policy", async () => {
  const result = await callTool(handleMcpRequest, "get_table_schema", {
    database_id: peopleId,
    table_name: "users",
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(Object.keys(result.payload).sort(), [
    "columns",
    "database",
    "foreignKeys",
    "hint",
    "indexes",
    "privacy_mode",
    "table",
    "type",
  ]);
  assert.equal(result.payload.database, "People");
  assert.equal(result.payload.table, "users");
  assert.equal(result.payload.privacy_mode, "strict");

  const columns = result.payload.columns as Record<string, unknown>[];
  assert.deepEqual(
    columns.map((column) => column.column_name),
    ["id", "name", "email"],
  );
  const email = columns.find((column) => column.column_name === "email")!;
  assert.equal(email.privacy, "mask");
  assert.match(result.payload.hint as string, /^Use execute_read_query to query this table\./);
});

test("get_table_schema for a missing table returns an MCP error with the not-found message", async () => {
  const result = await callTool(handleMcpRequest, "get_table_schema", {
    database_id: peopleId,
    table_name: "nope",
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.payload, {
    error: 'Table "nope" not found in database "People".',
    hint: "Call get_database_schema to list available table names.",
  });
});

test("a hidden table looks exactly like a missing one in both schema tools", async () => {
  await setPolicy({ mode: "strict", hiddenTables: ["users"] });
  try {
    const hiddenTable = await callTool(handleMcpRequest, "get_table_schema", {
      database_id: peopleId,
      table_name: "users",
    });
    const missingTable = await callTool(handleMcpRequest, "get_table_schema", {
      database_id: peopleId,
      table_name: "nope",
    });
    assert.equal(hiddenTable.isError, true);
    assert.equal(missingTable.isError, true);
    assert.deepEqual(hiddenTable.payload, {
      error: 'Table "users" not found in database "People".',
      hint: "Call get_database_schema to list available table names.",
    });
    assert.deepEqual(hiddenTable.payload, {
      ...missingTable.payload,
      error: 'Table "users" not found in database "People".',
    });

    const listed = await callTool(handleMcpRequest, "get_database_schema", {
      database_id: peopleId,
    });
    assert.deepEqual(listed.payload.table_names, ["orders"]);
  } finally {
    await setPolicy({ mode: "strict", hiddenTables: [] });
  }
});

test("get_table_schema reports a failed metadata read as an MCP error with a fallback hint", async () => {
  const result = await callTool(handleMcpRequest, "get_table_schema", {
    database_id: brokenId,
    table_name: "users",
  });
  assert.equal(result.isError, true);
  assert.deepEqual(Object.keys(result.payload).sort(), [
    "columns",
    "database",
    "error",
    "foreignKeys",
    "hint",
    "indexes",
    "table",
  ]);
  assert.equal(result.payload.database, "Broken");
  assert.equal(result.payload.table, "users");
  assert.deepEqual(result.payload.columns, []);
  assert.equal(typeof result.payload.error, "string");
});
