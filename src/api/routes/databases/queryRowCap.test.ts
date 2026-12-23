import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The SQL editor caps rows with the same rules as the MCP path: a subquery LIMIT must keep its
// meaning, and a query that cannot be capped is reported as an error instead of a server failure.

test("the SQL editor caps only the top-level LIMIT and reports queries it cannot cap", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-rowcap-"));
  const externalPath = join(directory, "nums.sqlite");
  process.env.DATABASE_PATH = join(directory, "control.sqlite");
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const Database = (await import("better-sqlite3")).default;
  const external = new Database(externalPath);
  external.exec("CREATE TABLE nums (id INTEGER PRIMARY KEY);");
  const insert = external.prepare("INSERT INTO nums (id) VALUES (?)");
  for (let id = 1; id <= 300; id += 1) insert.run(id);
  external.close();

  const { runMigrations } = await import("@server/db/runMigrations.ts");
  await runMigrations();
  const { app } = await import("@server/app.ts");
  const { closeAll } = await import("@server/services/connPool.ts");
  const { closeDb } = await import("@server/db/client.ts");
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
    body: JSON.stringify({ name: "Numbers", type: "sqlite", databaseName: externalPath }),
  });
  const { id } = (await create.json()) as { id: string };

  const run = async (query: string, limit?: number) => {
    const response = await app.request(`/api/databases/${id}/query`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, ...(limit === undefined ? {} : { limit }) }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      success: boolean;
      rows: { id: number }[];
      truncated: boolean;
      error: string | null;
    };
  };

  // The subquery's LIMIT 200 must still return 200 rows; only the outer page is capped at 100.
  const subquery = await run(
    "SELECT id FROM (SELECT id FROM nums ORDER BY id LIMIT 200) AS s WHERE id > 100",
  );
  assert.equal(subquery.success, true);
  assert.equal(subquery.rows.length, 100);
  assert.equal(subquery.rows[0]!.id, 101);
  assert.equal(subquery.rows[99]!.id, 200);
  assert.equal(subquery.truncated, false);

  // An outer query with no LIMIT gets one, and reports truncation when more rows exist.
  const unlimited = await run("SELECT id FROM nums ORDER BY id", 10);
  assert.equal(unlimited.rows.length, 10);
  assert.equal(unlimited.truncated, true);

  // Two top-level LIMIT clauses cannot be capped safely; the editor reports that.
  const twoLimits = await run("SELECT id FROM nums ORDER BY id LIMIT 5 LIMIT 6");
  assert.equal(twoLimits.success, false);
  assert.match(twoLimits.error ?? "", /Only one top-level LIMIT/);
});
