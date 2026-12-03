import type { McpClientSummary } from "@server/mcp/clientCatalog.ts";
import type { PrivacyAuditSummary } from "@server/privacy/constants.ts";

import { platform } from "@/platform";

export type ActivityStatus = "success" | "error" | "timeout" | "blocked";
/** protected: the privacy policy masked, hashed or blocked data; rejected: it refused the query. */
export type ActivityPrivacyFilter = "protected" | "rejected";
export type ActivitySource = "mcp" | "agent" | "app";
export type DailyStatsSource = ActivitySource | "all";

export interface DailyActivityStat {
  date: string;
  toolCalls: number;
  queries: number;
  errors: number;
  avgMs: number | null;
  rows: number;
}

export interface ActivityItem {
  id: string;
  kind: "query" | "tool";
  tool: string;
  databaseConnectionId: string | null;
  databaseName: string | null;
  status: string;
  createdAt: string;
  durationMs: number | null;
  rows: number | null;
  error: string | null;
  source: ActivitySource;
  /** AI client that made the request, as it named itself. Null for app activity and older logs. */
  client: McpClientSummary | null;
  args: string | null;
  hint: string | null;
  /** Privacy mode applied to an AI client query; null for app queries and tool calls. */
  privacyMode: "strict" | "balanced" | "full" | null;
  /** What the privacy policy did. Column names and counts only, never values. */
  privacy: PrivacyAuditSummary | null;
}

export interface ActivityResponse {
  items: ActivityItem[];
  total: number;
}

export interface ActivityFilters {
  limit: number;
  offset: number;
  databaseId?: string;
  status?: ActivityStatus;
  privacy?: ActivityPrivacyFilter;
  tool?: string;
  source?: ActivitySource;
  /** AI client name as reported by the client (McpClientSummary.name). */
  client?: string;
  from?: string;
}

export async function getActivity(filters: ActivityFilters): Promise<ActivityResponse> {
  const query = new URLSearchParams({
    limit: String(filters.limit),
    offset: String(filters.offset),
  });
  if (filters.databaseId) query.set("databaseId", filters.databaseId);
  if (filters.status) query.set("status", filters.status);
  if (filters.privacy) query.set("privacy", filters.privacy);
  if (filters.tool) query.set("tool", filters.tool);
  if (filters.source) query.set("source", filters.source);
  if (filters.client) query.set("client", filters.client);
  if (filters.from) query.set("from", filters.from);
  const serverInfo = await platform.getServerInfo();
  const response = await fetch(`${serverInfo.baseUrl}/api/activity?${query}`, {
    headers: { "X-App-Session": serverInfo.sessionToken },
  });
  if (!response.ok) throw new Error("Could not load recent activity");
  return response.json();
}

/** Downloads the filtered activity as a file. The server caps exports and flags truncation in the CSV header. */
export async function exportActivity(
  format: "csv" | "json",
  filters: Omit<ActivityFilters, "limit" | "offset">,
): Promise<{ blob: Blob; truncated: boolean }> {
  const query = new URLSearchParams({ format });
  if (filters.databaseId) query.set("databaseId", filters.databaseId);
  if (filters.status) query.set("status", filters.status);
  if (filters.privacy) query.set("privacy", filters.privacy);
  if (filters.tool) query.set("tool", filters.tool);
  if (filters.source) query.set("source", filters.source);
  if (filters.client) query.set("client", filters.client);
  if (filters.from) query.set("from", filters.from);
  const serverInfo = await platform.getServerInfo();
  const response = await fetch(`${serverInfo.baseUrl}/api/activity/export?${query}`, {
    headers: { "X-App-Session": serverInfo.sessionToken },
  });
  if (!response.ok) throw new Error("Could not export activity");
  return { blob: await response.blob(), truncated: response.headers.get("X-Truncated") === "true" };
}

/** AI clients seen in the activity log, most recent first. */
export async function getActivityClients(): Promise<McpClientSummary[]> {
  const serverInfo = await platform.getServerInfo();
  const response = await fetch(`${serverInfo.baseUrl}/api/activity/clients`, {
    headers: { "X-App-Session": serverInfo.sessionToken },
  });
  if (!response.ok) throw new Error("Could not load AI clients");
  return ((await response.json()) as { clients: McpClientSummary[] }).clients;
}

export async function getDailyActivityStats(
  source: DailyStatsSource,
): Promise<DailyActivityStat[]> {
  const serverInfo = await platform.getServerInfo();
  const response = await fetch(`${serverInfo.baseUrl}/api/stats/daily?days=30&source=${source}`, {
    headers: { "X-App-Session": serverInfo.sessionToken },
  });
  if (!response.ok) throw new Error("Could not load daily usage statistics");
  const result = (await response.json()) as { days: DailyActivityStat[] };
  return result.days;
}
