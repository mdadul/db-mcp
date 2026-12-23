/**
 * Rejects if `query` does not settle within `timeoutMs`. The timer is cleared as soon as the query
 * settles, so a fast query leaves no timer running.
 */
export async function withQueryTimeout<T>(query: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      query,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Query timed out after ${timeoutMs / 1000}s`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
