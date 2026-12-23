import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeAll, getExecutor, removeConnection, type DbConfig } from "./connPool.ts";

test("connection pool", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-connpool-"));
  t.after(async () => {
    await closeAll();
    await rm(directory, { recursive: true, force: true });
  });
  // SQLite files are opened read-only and never created, so each fixture database must exist.
  const Database = (await import("better-sqlite3")).default;
  for (const name of ["a", "b", "c", "d", "race", "retry"]) {
    new Database(join(directory, `${name}.sqlite`)).close();
  }

  const config = (name: string): DbConfig => ({
    type: "sqlite",
    host: "",
    port: 0,
    databaseName: join(directory, `${name}.sqlite`),
    username: "",
    encryptedCredentials: "",
    ssl: false,
  });

  await t.test("returns the same executor for the same connection id", async () => {
    const first = await getExecutor("conn-a", config("a"));
    const second = await getExecutor("conn-a", config("a"));
    assert.equal(first, second);
    assert.deepEqual(await first.query("SELECT 1 AS one"), [{ one: 1 }]);
  });

  await t.test("keeps a separate executor per connection id", async () => {
    const a = await getExecutor("conn-a", config("a"));
    const b = await getExecutor("conn-b", config("b"));
    assert.notEqual(a, b);
  });

  await t.test("concurrent first requests share one executor", async () => {
    const [first, second] = await Promise.all([
      getExecutor("conn-race", config("race")),
      getExecutor("conn-race", config("race")),
    ]);
    assert.equal(first, second);
  });

  await t.test("a failed open is not cached, so a later request can succeed", async () => {
    const broken: DbConfig = { ...config("broken"), type: "postgresql", encryptedCredentials: "x" };
    await assert.rejects(getExecutor("conn-retry", broken));
    const executor = await getExecutor("conn-retry", config("retry"));
    assert.deepEqual(await executor.query("SELECT 3 AS three"), [{ three: 3 }]);
  });

  await t.test("removeConnection makes the next request open a fresh executor", async () => {
    const before = await getExecutor("conn-c", config("c"));
    await removeConnection("conn-c");
    const after = await getExecutor("conn-c", config("c"));
    assert.notEqual(before, after);
    assert.deepEqual(await after.query("SELECT 2 AS two"), [{ two: 2 }]);
  });

  await t.test("removeConnection on an unknown id does nothing", async () => {
    await assert.doesNotReject(removeConnection("never-opened"));
  });

  await t.test("closeAll empties the cache so later requests open new executors", async () => {
    const before = await getExecutor("conn-d", config("d"));
    await closeAll();
    const after = await getExecutor("conn-d", config("d"));
    assert.notEqual(before, after);
  });
});
