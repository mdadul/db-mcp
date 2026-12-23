import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the unauthenticated health endpoint does not expose the process id", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-health-"));
  process.env.DATABASE_PATH = join(directory, "control.sqlite");
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const { runMigrations } = await import("@server/db/runMigrations.ts");
  await runMigrations();
  const { app } = await import("@server/app.ts");
  const { closeDb } = await import("@server/db/client.ts");
  t.after(async () => {
    closeDb();
    await rm(directory, { recursive: true, force: true });
    delete process.env.DATABASE_PATH;
    delete process.env.ENCRYPTION_KEY;
  });

  const response = await app.request("/api/health");
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["app", "status", "version"]);
  assert.equal(body.status, "ok");
});
