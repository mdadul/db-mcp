import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("a date-only 'to' includes the whole day, and a timestamp keeps its exact bound", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-activity-dates-"));
  process.env.DATABASE_PATH = join(directory, "control.sqlite");
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const { runMigrations } = await import("@server/db/runMigrations.ts");
  await runMigrations();
  const { app } = await import("@server/app.ts");
  const { closeDb, db } = await import("@server/db/client.ts");
  const { databaseConnections, queryLogs } = await import("@server/db/schema.ts");
  t.after(async () => {
    closeDb();
    await rm(directory, { recursive: true, force: true });
    delete process.env.DATABASE_PATH;
    delete process.env.ENCRYPTION_KEY;
  });

  await db.insert(databaseConnections).values({
    id: "dated-db",
    name: "Dated",
    type: "sqlite",
    host: "",
    port: 0,
    databaseName: ":memory:",
    username: "",
    encryptedCredentials: "{}",
  });
  await db.insert(queryLogs).values({
    databaseConnectionId: "dated-db",
    query: "SELECT 1",
    executionTimeMs: 1,
    rowCount: 1,
    status: "success",
    source: "app",
    createdAt: new Date("2024-03-10T18:00:00Z"),
  });

  const countFor = async (to: string) => {
    const response = await app.request(`/api/activity?to=${encodeURIComponent(to)}`);
    assert.equal(response.status, 200, to);
    return ((await response.json()) as { items: unknown[] }).items.length;
  };

  assert.equal(await countFor("2024-03-10"), 1, "the whole day is included");
  assert.equal(await countFor("2024-03-09"), 0, "the day before is excluded");
  assert.equal(await countFor("2024-03-10T17:59:00Z"), 0, "a timestamp keeps its exact bound");
  assert.equal(await countFor("2024-03-10T18:00:00Z"), 1, "a timestamp includes its own instant");
});
