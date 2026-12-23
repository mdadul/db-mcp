import { createExecutor, type DbConfig, type DbExecutor } from "./dbExecutor.ts";

export type { DbConfig, DbExecutor };

/**
 * Executor pools keyed by database connection id. Each entry is the pending open, so concurrent
 * first requests for one connection share a single pool instead of each opening their own.
 */
const pools = new Map<string, Promise<DbExecutor>>();

export function getExecutor(id: string, config: DbConfig): Promise<DbExecutor> {
  const cached = pools.get(id);
  if (cached) return cached;

  const opening = createExecutor(config);
  pools.set(id, opening);
  // A failed open must not stay cached, or the connection could not be used again until restart.
  opening.catch(() => {
    if (pools.get(id) === opening) pools.delete(id);
  });
  return opening;
}

/** Gracefully end every cached pool. Called on server shutdown. */
export async function closeAll(): Promise<void> {
  const opening = [...pools.values()];
  pools.clear();
  await Promise.all(opening.map(closeOpened));
}

/** Remove and gracefully end the cached pool for a database connection. */
export async function removeConnection(id: string): Promise<void> {
  const opening = pools.get(id);
  if (!opening) return;
  pools.delete(id);
  await closeOpened(opening);
}

/** Closes a pool once it has opened. A failed open has nothing to close; a failed close is logged. */
async function closeOpened(opening: Promise<DbExecutor>): Promise<void> {
  const executor = await opening.catch(() => undefined);
  if (!executor) return;
  try {
    await executor.close();
  } catch (err) {
    console.error(
      "[DB] failed to close a connection pool",
      err instanceof Error ? err.name : "unknown",
    );
  }
}
