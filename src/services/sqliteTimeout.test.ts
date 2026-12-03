import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import BetterSqlite3 from "better-sqlite3";

import { createExecutor } from "./dbExecutor.ts";

test("file-backed AI SQLite queries can time out without blocking the sidecar event loop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-sqlite-timeout-"));
  const databasePath = join(directory, "test.sqlite");
  const database = new BetterSqlite3(databasePath);
  database.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
  database.prepare("INSERT INTO sample (label) VALUES (?)").run("ready");
  database.close();

  const executor = await createExecutor({
    type: "sqlite",
    host: "",
    port: 0,
    databaseName: databasePath,
    username: "",
    encryptedCredentials: "",
    ssl: false,
  });

  try {
    const result = await executor.queryDetailed<{ id: number; label: string }>(
      "SELECT id, label FROM sample",
      { timeoutMs: 2000 },
    );
    assert.deepEqual(result.rows, [{ id: 1, label: "ready" }]);
    assert.deepEqual(result.fields, [
      { name: "id", table: "sample", column: "id" },
      { name: "label", table: "sample", column: "label" },
    ]);

    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 20);
    const startedAt = Date.now();
    await assert.rejects(
      executor.queryDetailed(
        "WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1000000000) SELECT sum(n) FROM numbers",
        {
          timeoutMs: 100,
        },
      ),
      (error: Error) => error.name === "QueryTimeoutError",
    );
    const elapsedMs = Date.now() - startedAt;
    clearTimeout(timer);

    assert.equal(timerFired, true, "the main thread timer should fire during the SQLite query");
    assert.ok(elapsedMs < 1500, `the worker should terminate promptly (took ${elapsedMs}ms)`);
  } finally {
    await executor.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("in-memory SQLite queries retain the existing connection", async () => {
  const executor = await createExecutor({
    type: "sqlite",
    host: "",
    port: 0,
    databaseName: ":memory:",
    username: "",
    encryptedCredentials: "",
    ssl: false,
  });

  try {
    const result = await executor.queryDetailed<{ value: number }>("SELECT 42 AS value", {
      timeoutMs: 1000,
    });
    assert.deepEqual(result.rows, [{ value: 42 }]);
  } finally {
    await executor.close();
  }
});
