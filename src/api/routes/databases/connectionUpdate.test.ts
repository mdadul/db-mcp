import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("an update cannot silently change the engine of a connection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "db-mcp-update-"));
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

  const create = await app.request("/api/databases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Local",
      type: "sqlite",
      databaseName: join(directory, "local.sqlite"),
    }),
  });
  const { id } = (await create.json()) as { id: string };

  const patch = (body: Record<string, unknown>) =>
    app.request(`/api/databases/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  // The engine cannot change in place: the stored credentials and paths belong to the old engine.
  const changed = await patch({ type: "postgresql" });
  assert.equal(changed.status, 400);
  assert.match(((await changed.json()) as { error: string }).error, /engine .* cannot be changed/);

  // Sending the engine it already has, as the edit form does, is fine.
  const renamed = await patch({ type: "sqlite", name: "Renamed" });
  assert.equal(renamed.status, 200);
  const body = (await renamed.json()) as { name: string; type: string };
  assert.equal(body.name, "Renamed");
  assert.equal(body.type, "sqlite");
});
