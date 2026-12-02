import { runProtectedQuery, type QueryPayload } from "../../privacy/protectedQuery.ts";

/** Runs a read-only query for an AI client. Results pass through the global privacy policy. */
export async function executeReadQuery(
  databaseId: string,
  query: string,
  limit?: number,
): Promise<{ payload: QueryPayload; isError: boolean }> {
  const { payload, isError } = await runProtectedQuery(databaseId, query, limit, { source: "mcp" });
  return { payload, isError };
}
