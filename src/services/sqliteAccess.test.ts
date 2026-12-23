import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createExecutor, type DbConfig } from "./dbExecutor.ts";

// The text check in assertReadOnly is the first line of defence. The driver handle must also refuse
// writes, so a query that slips past the text check still cannot change a user's database.

test("file-backed SQLite connections are read-only at the driver", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-sqlite-access-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "data.sqlite");

  const Database = (await import("better-sqlite3")).default;
  const seed = new Database(path);
  seed.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t (id) VALUES (1);");
  seed.close();

  const executor = await createExecutor(config(path));
  t.after(() => executor.close());

  assert.deepEqual(await executor.query("SELECT COUNT(*) AS n FROM t"), [{ n: 1 }]);
  // A plain INSERT already fails, because better-sqlite3 refuses statements that return no rows.
  // INSERT ... RETURNING returns a row, so only the handle's read-only flag stops it.
  await assert.rejects(executor.query("INSERT INTO t (id) VALUES (2) RETURNING id"));
  assert.deepEqual(await executor.query("SELECT COUNT(*) AS n FROM t"), [{ n: 1 }]);
});

test("connecting to a missing SQLite file does not create it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-sqlite-missing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "missing.sqlite");

  await assert.rejects(createExecutor(config(path)));
  assert.equal(existsSync(path), false);
});

function config(databaseName: string): DbConfig {
  return {
    type: "sqlite",
    host: "",
    port: 0,
    databaseName,
    username: "",
    encryptedCredentials: "",
    ssl: false,
  };
}
