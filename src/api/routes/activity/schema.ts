import { z } from "zod";

import { QUERY_LOG_STATUSES } from "../../../db/schema.ts";

const isoDate = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Use an ISO 8601 date")
  .optional();

export const activityFilterSchema = z.object({
  databaseId: z.string().min(1).max(128).optional(),
  status: z.enum(QUERY_LOG_STATUSES).optional(),
  tool: z.string().trim().min(1).max(128).optional(),
  source: z.enum(["mcp", "app"]).optional(),
  /** AI client name as reported in its MCP initialize request. */
  client: z.string().trim().min(1).max(64).optional(),
  /** protected: the privacy policy masked, hashed or blocked data; rejected: it refused the query. */
  privacy: z.enum(["protected", "rejected"]).optional(),
  from: isoDate,
  to: isoDate,
});

export const activityQuerySchema = activityFilterSchema.extend({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

export const activityExportSchema = activityFilterSchema.extend({
  format: z.enum(["csv", "json"]).default("csv"),
});

export type ActivityFilters = z.infer<typeof activityFilterSchema>;
