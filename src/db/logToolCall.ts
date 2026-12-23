import type { McpClientIdentity } from "@server/mcp/clientIdentity.ts";
import { sanitizeToolArgs } from "@server/services/activitySanitizer.ts";

import { db } from "./client.ts";
import { toolCalls } from "./schema.ts";

export interface ToolCallLog {
  tool: string;
  status?: "success" | "error";
  databaseConnectionId?: string;
  args?: unknown;
  /** The AI client that made the call, or null when it is not known. */
  client: McpClientIdentity | null;
}

export function logToolCall({
  tool,
  status = "success",
  databaseConnectionId,
  args,
  client,
}: ToolCallLog): void {
  db.insert(toolCalls)
    .values({
      tool,
      clientName: client?.name ?? null,
      clientVersion: client?.version ?? null,
      status,
      databaseConnectionId: databaseConnectionId ?? null,
      args: sanitizeToolArgs(args),
    })
    .catch(() => {});
}
