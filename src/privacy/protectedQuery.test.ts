import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/** Calls an MCP tool through the real HTTP transport, as an AI client would. */
async function callTool(
  handle: (req: Request) => Promise<Response>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; payload: Record<string, unknown> }> {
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
  return {
    isError: body.result.isError,
    payload: JSON.parse(body.result.content[0]!.text) as Record<string, unknown>,
  };
}

test("MCP results pass through the privacy policy and the preview shows the same payload", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-privacy-"));
  const externalPath = join(directory, "external.sqlite");
  process.env.DATABASE_PATH = join(directory, "control.sqlite");
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const Database = (await import("better-sqlite3")).default;
  const external = new Database(externalPath);
  external.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT, notes TEXT);
    INSERT INTO users VALUES
      (101, 'John', 'john@gmail.com', '+8801712345678', '$2b$12$KIXQJ1rC0X8nH0xqY1vL1eW6nB3hY7kJ8mN9pQ2rS3tU4vW5xY6zA', 'VIP'),
      (102, 'Sarah', 'sarah@mail.com', '+8801798765421', 'x', 'reach at sarah.alt@mail.com'),
      (103, 'Alex', 'alex@gmail.com', '+8801755555556', 'y', NULL);
  `);
  external.close();

  const { runMigrations } = await import("@server/db/runMigrations.ts");
  await runMigrations();
  const { app } = await import("@server/app.ts");
  const { handleMcpRequest } = await import("@server/mcp/server.ts");
  const { closeAll } = await import("@server/services/connPool.ts");
  const { closeDb, db } = await import("@server/db/client.ts");
  const { privacyPolicy, queryLogs } = await import("@server/db/schema.ts");
  t.after(async () => {
    await closeAll();
    closeDb();
    await rm(directory, { recursive: true, force: true });
    delete process.env.DATABASE_PATH;
    delete process.env.ENCRYPTION_KEY;
  });

  const create = await app.request("/api/databases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "People", type: "sqlite", databaseName: externalPath }),
  });
  const connection = (await create.json()) as { id: string };
  const initialPolicy = await app.request("/api/privacy");
  assert.equal(initialPolicy.status, 200);
  assert.equal((await db.select().from(privacyPolicy)).length, 0);
  assert.equal(
    ((await initialPolicy.json()) as { policy: { mode: string } }).policy.mode,
    "strict",
    "missing global policy defaults to Strict",
  );

  // --- Strict: masked, blocked column returned masked, free text scanned ---
  const strictResult = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT * FROM users ORDER BY id",
  });
  assert.equal(strictResult.isError, undefined);
  const strictPayload = strictResult.payload as {
    columns: string[];
    rows: Record<string, unknown>[];
    privacy: {
      mode: string;
      masked_columns: string[];
      blocked_columns: string[];
      masked_values: number;
    };
    hint: string;
  };
  assert.deepEqual(strictPayload.columns, [
    "id",
    "name",
    "email",
    "phone",
    "password_hash",
    "notes",
  ]);
  assert.deepEqual(strictPayload.rows[0], {
    id: 101,
    name: "John",
    email: "j***@gmail.com",
    phone: "+8801****78",
    password_hash: "********",
    notes: "VIP",
  });
  assert.equal(strictPayload.rows[1]!.notes, "reach at s***@mail.com");
  assert.deepEqual(strictPayload.privacy.blocked_columns, ["password_hash"]);
  assert.equal(strictPayload.privacy.masked_values, 9);
  assert.match(strictPayload.hint, /strict privacy policy/);
  assert.equal(JSON.stringify(strictPayload).includes("john@gmail.com"), false);
  assert.equal(JSON.stringify(strictPayload).includes("$2b$12$"), false);

  // Selecting a blocked column by name returns it masked instead of rejecting the query
  const blockedSelected = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT id, password_hash AS secret FROM users WHERE id = 102",
  });
  assert.equal(blockedSelected.isError, undefined);
  assert.deepEqual((blockedSelected.payload as { rows: unknown[] }).rows, [
    { id: 102, secret: "********" },
  ]);

  // Aliasing a column does not escape its rule
  const aliased = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT email AS contact FROM users WHERE id = 101",
  });
  assert.deepEqual((aliased.payload as { rows: unknown[] }).rows, [{ contact: "j***@gmail.com" }]);

  const computedMaskedColumn = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT upper(email) AS shout FROM users WHERE id = 101",
  });
  assert.equal(computedMaskedColumn.isError, true);
  assert.match(String(computedMaskedColumn.payload.error), /masked or hashed column/);

  // Inference through a predicate on a blocked column is rejected before the query runs
  const inference = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT count(*) AS n FROM users WHERE password_hash LIKE '$2b$%'",
  });
  assert.equal(inference.isError, true);
  assert.match(String(inference.payload.error), /blocked column/);

  // Driver errors come back as a structured, sanitized payload (see engine.test.ts for echo cases)
  const echo = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT * FROM users WHERE id = 1 AND emial = 'x'",
  });
  assert.equal(echo.isError, true);
  assert.match(String(echo.payload.error), /emial/);
  assert.equal(typeof echo.payload.hint, "string");

  // Schema tool reports the action per column
  const schema = await callTool(handleMcpRequest, "get_table_schema", {
    database_id: connection.id,
    table_name: "users",
  });
  const schemaColumns = (schema.payload as { columns: { column_name: string; privacy?: string }[] })
    .columns;
  assert.equal(
    schemaColumns.find((column) => column.column_name === "password_hash")?.privacy,
    "block",
  );
  assert.equal(schemaColumns.find((column) => column.column_name === "email")?.privacy, "mask");
  assert.equal(schemaColumns.find((column) => column.column_name === "id")?.privacy, undefined);

  // --- Preview returns exactly what the MCP tool returned ---
  const previewResponse = await app.request(`/api/databases/${connection.id}/privacy/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "SELECT * FROM users ORDER BY id" }),
  });
  const preview = (await previewResponse.json()) as { payload: unknown; isError: boolean };
  assert.equal(preview.isError, false);
  assert.deepEqual(preview.payload, strictPayload);

  // --- Policy API ---
  const fullWithoutConfirm = await app.request("/api/privacy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "full" }),
  });
  assert.equal(fullWithoutConfirm.status, 400, "Full mode needs explicit opt-in");
  assert.equal(
    ((await (await app.request("/api/privacy")).json()) as { policy: { mode: string } }).policy
      .mode,
    "strict",
  );

  const update = await app.request("/api/privacy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mode: "balanced",
      columnRules: [{ table: "users", column: "notes", action: "block" }],
      limits: { maxRows: 2, maxResponseBytes: 100_000, timeoutMs: 5000 },
    }),
  });
  assert.equal(update.status, 200);
  const stored = (await (await app.request("/api/privacy")).json()) as {
    policy: { mode: string; columnRules: unknown[]; limits: { maxRows: number } };
  };
  assert.equal(stored.policy.mode, "balanced");
  assert.equal(stored.policy.limits.maxRows, 2);

  // Previewing a different, unsaved mode must leave the saved global policy untouched.
  const unsavedPreviewResponse = await app.request(
    `/api/databases/${connection.id}/privacy/preview`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "SELECT id FROM users", policy: { mode: "strict" } }),
    },
  );
  assert.equal(unsavedPreviewResponse.status, 200);
  const afterPreview = (await (await app.request("/api/privacy")).json()) as {
    policy: { mode: string };
  };
  assert.equal(afterPreview.policy.mode, "balanced");

  const limited = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT id, notes FROM users",
    limit: 1000,
  });
  assert.equal(limited.isError, undefined, "a blocked column in the SELECT list is masked");
  assert.deepEqual(
    (limited.payload as { rows: Record<string, unknown>[] }).rows.map((row) => row.notes),
    ["********", "********"],
  );
  const filteredOnBlocked = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT id FROM users WHERE notes = 'VIP'",
  });
  assert.equal(filteredOnBlocked.isError, true, "filtering on a blocked column is rejected");
  const capped = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT id FROM users",
    limit: 1000,
  });
  assert.equal((capped.payload as { row_count: number }).row_count, 2, "global row ceiling wins");
  assert.equal((capped.payload as { truncated: boolean }).truncated, true);
  const cappedPayload = capped.payload as {
    row_limit: number;
    has_more: boolean;
    complete: boolean;
  };
  assert.equal(cappedPayload.row_limit, 2, "row_limit reports the ceiling that applied");
  assert.equal(cappedPayload.has_more, true, "has_more signals rows beyond the limit");
  assert.equal(cappedPayload.complete, false, "a capped result is not complete");

  // Constructs the engine cannot run are rejected before the round trip, with a placeholder hint.
  const placeholder = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT id FROM users WHERE name = '<customer_name>'",
  });
  assert.equal(placeholder.isError, true, "placeholder text is rejected");
  assert.match(String(placeholder.payload.hint), /Replace the placeholder/);

  // include_total returns the exact count of matching rows, not just the rows that fit the limit.
  const counted = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT id FROM users",
    limit: 1,
    include_total: true,
  });
  const totalQuery = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT COUNT(*) AS n FROM users",
  });
  const expectedTotal = (totalQuery.payload as { rows: { n: number }[] }).rows[0]?.n;
  assert.equal((counted.payload as { total_rows: number }).total_rows, Number(expectedTotal));
  assert.equal((counted.payload as { row_count: number }).row_count, 1);
  assert.match(String((counted.payload as { hint: string }).hint), /match in total/);

  // --- Audit log stores metadata, never values ---
  const logs = await db.select().from(queryLogs);
  const mcpLogs = logs.filter((entry) => entry.source === "mcp");
  assert.ok(
    mcpLogs.some(
      (entry) => entry.status === "blocked" && entry.privacySummary?.includes('"rejected":true'),
    ),
  );
  const withSummary = mcpLogs.find((entry) => entry.privacySummary?.includes("password_hash"));
  assert.ok(withSummary);
  for (const entry of logs) {
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes("john@gmail.com"), false);
    assert.equal(serialized.includes("+8801712345678"), false);
  }

  // The user's own SQL editor is not filtered
  const appQuery = await app.request(`/api/databases/${connection.id}/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "SELECT email FROM users WHERE id = 101" }),
  });
  assert.deepEqual(((await appQuery.json()) as { rows: unknown[] }).rows, [
    { email: "john@gmail.com" },
  ]);

  // Hidden tables are absent from MCP schema tools and blocked before execution.
  const hideTable = await app.request("/api/privacy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "balanced", hiddenTables: ["users"] }),
  });
  assert.equal(hideTable.status, 200);
  const firstPreviewAfterHide = await app.request(
    `/api/databases/${connection.id}/privacy/preview`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "SELECT * FROM users" }),
    },
  );
  assert.equal(
    ((await firstPreviewAfterHide.json()) as { isError: boolean }).isError,
    true,
    "the preview uses the global hidden-table rule on the first connection",
  );
  const firstHiddenMcpQuery = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT * FROM users",
  });
  assert.equal(firstHiddenMcpQuery.isError, true);
  assert.equal(
    (firstHiddenMcpQuery.payload.privacy as { mode: string }).mode,
    "balanced",
    "the first connection reports the global policy mode",
  );

  // Connections created after a policy update use the same global policy.
  const secondPath = join(directory, "second.sqlite");
  const secondDb = new Database(secondPath);
  secondDb.exec(
    "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT); INSERT INTO users VALUES (1, 'other@example.com');",
  );
  secondDb.close();
  const secondConnectionResponse = await app.request("/api/databases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Second", type: "sqlite", databaseName: secondPath }),
  });
  const secondConnection = (await secondConnectionResponse.json()) as { id: string };
  const secondHiddenQuery = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: secondConnection.id,
    query: "SELECT * FROM users",
  });
  assert.equal(secondHiddenQuery.isError, true, "new connections use the global hidden-table rule");
  assert.equal(
    (secondHiddenQuery.payload.privacy as { mode: string }).mode,
    "balanced",
    "the new connection reports the same global policy mode",
  );
  assert.equal(
    secondHiddenQuery.payload.error,
    "The query references a table that is not available to AI clients.",
  );
  const secondPreviewResponse = await app.request(
    `/api/databases/${secondConnection.id}/privacy/preview`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "SELECT * FROM users" }),
    },
  );
  const secondPreview = (await secondPreviewResponse.json()) as {
    isError: boolean;
    payload: { error?: string };
  };
  assert.equal(secondPreview.isError, true);
  assert.equal(
    secondPreview.payload.error,
    "The query references a table that is not available to AI clients.",
    "the preview uses the same global policy on the second connection",
  );

  await db.update(privacyPolicy).set({ settings: "{broken" });
  const corruptSettings = (await (await app.request("/api/privacy")).json()) as {
    policy: { mode: string; hiddenTables: string[] };
  };
  assert.equal(corruptSettings.policy.mode, "strict");
  assert.deepEqual(corruptSettings.policy.hiddenTables, []);
  const restorePolicy = await app.request("/api/privacy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "balanced", hiddenTables: ["users"] }),
  });
  assert.equal(restorePolicy.status, 200);
  const firstHiddenQuery = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT * FROM users",
  });
  const secondStillHiddenQuery = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: secondConnection.id,
    query: "SELECT * FROM users",
  });
  assert.equal(firstHiddenQuery.isError, true);
  assert.equal(secondStillHiddenQuery.isError, true);
  const listedSchema = await callTool(handleMcpRequest, "get_database_schema", {
    database_id: connection.id,
  });
  assert.deepEqual((listedSchema.payload as { tables: unknown[] }).tables, []);

  const hiddenSchema = await callTool(handleMcpRequest, "get_table_schema", {
    database_id: connection.id,
    table_name: "users",
  });
  const missingSchema = await callTool(handleMcpRequest, "get_table_schema", {
    database_id: connection.id,
    table_name: "made_up_table",
  });
  const hiddenSchemaText = JSON.stringify(hiddenSchema.payload).replaceAll(
    "users",
    "made_up_table",
  );
  assert.equal(hiddenSchemaText, JSON.stringify(missingSchema.payload));

  const hiddenQuery = await callTool(handleMcpRequest, "execute_read_query", {
    database_id: connection.id,
    query: "SELECT * FROM users",
  });
  assert.equal(hiddenQuery.isError, true);
  assert.equal(
    hiddenQuery.payload.error,
    "The query references a table that is not available to AI clients.",
  );
  assert.equal(
    hiddenQuery.payload.hint,
    "Use get_database_schema to list the tables you can query.",
  );
});
