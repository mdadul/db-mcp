import { runProtectedQuery, type QueryPayload } from "@server/privacy/protectedQuery.ts";

export interface ExecuteReadQueryOptions {
  limit?: number;
  timeoutMs?: number;
  includeTotal?: boolean;
}

/** Runs a read-only query for an AI client. Results pass through the global privacy policy. */
export async function executeReadQuery(
  databaseId: string,
  query: string,
  options: ExecuteReadQueryOptions = {},
): Promise<{ payload: QueryPayload; isError: boolean }> {
  const { payload, isError } = await runProtectedQuery(databaseId, query, options.limit, {
    source: "mcp",
    timeoutMs: options.timeoutMs,
    includeTotal: options.includeTotal,
  });
  return { payload, isError };
}
