import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import { logToolCall } from "../db/logToolCall.ts";
import { LIMIT_BOUNDS } from "../privacy/constants.ts";
import { MAX_ROWS } from "../query/safety.ts";
import {
  clientFromInitialize,
  clientFromUserAgent,
  decodeSessionId,
  encodeSessionId,
  runWithMcpClient,
} from "./clientIdentity.ts";
import { executeReadQuery } from "./tools/executeReadQuery.ts";
import { getDatabaseSchema } from "./tools/getDatabaseSchema.ts";
import { getTableSchema } from "./tools/getTableSchema.ts";
import { listDatabases } from "./tools/listDatabases.ts";

// ---------------------------------------------------------------------------
// Tool registration — called for each new session's McpServer instance
// ---------------------------------------------------------------------------

/** Sent to clients at initialize, so an agent knows what this server is for and how to start. */
const SERVER_INSTRUCTIONS =
  "DB MCP gives read-only access to databases the user has connected in DB MCP. " +
  "Workflow: list_databases (get database_id) -> get_database_schema (find tables; filter words may be approximate) -> get_table_schema (columns, keys, column comments, enum values) -> execute_read_query. " +
  "Results are privacy-filtered: check the privacy field and the has_more and row_limit fields before concluding a result is complete. " +
  "Query timestamps are whatever the database stores; check the column comment or ask the user for the timezone before comparing dates.";

function registerTools(server: McpServer) {
  server.registerTool(
    "list_databases",
    {
      description:
        "Start here. List all enabled databases DB MCP can query. Each result includes 'database_id' (use this in other tool calls), 'name', 'type' (postgresql|mysql|sqlite|redshift|mongodb), and 'database_name'.",
      inputSchema: {},
    },
    async () => {
      logToolCall("list_databases", "success", undefined, {});
      return { content: [{ type: "text", text: await listDatabases() }] };
    },
  );

  server.registerTool(
    "get_database_schema",
    {
      description:
        "List tables in a database. Use the optional 'filter' to search by table name. Words may be partial or misspelled, and schema-qualified names are matched too; results are ranked by match_score. Omit filter to list all tables. Always call this before get_table_schema.",
      inputSchema: {
        database_id: z.string().describe("The database ID returned by list_databases."),
        filter: z
          .string()
          .optional()
          .describe(
            "Optional words to find in table names, for example 'dispatch run history'. Approximate matches are returned, ranked by match_score.",
          ),
      },
    },
    async ({ database_id, filter }) => {
      logToolCall("get_database_schema", "success", database_id, { database_id, filter });
      return { content: [{ type: "text", text: await getDatabaseSchema(database_id, filter) }] };
    },
  );

  server.registerTool(
    "get_table_schema",
    {
      description: "Get the full column structure, indexes, and foreign keys for a specific table.",
      inputSchema: {
        database_id: z.string().describe("The database ID returned by list_databases."),
        table_name: z.string().describe("The table name."),
      },
    },
    async ({ database_id, table_name }) => {
      logToolCall("get_table_schema", "success", database_id, { database_id, table_name });
      return { content: [{ type: "text", text: await getTableSchema(database_id, table_name) }] };
    },
  );

  server.registerTool(
    "execute_read_query",
    {
      description:
        "Execute a read-only SQL query (SELECT, EXPLAIN, DESCRIBE, SHOW). Write operations are blocked. A LIMIT is automatically injected if omitted. Use the 'limit' argument to control row count (default 100, max 1000; the global policy may set a lower ceiling). Pass 'database_id' from list_databases. Results pass through the global privacy policy: sensitive columns come back masked or hashed. Blocked columns can be selected and come back masked, but queries that filter, join, group, sort or compute on them are rejected. The 'privacy' field in the result lists what was protected.",
      inputSchema: {
        database_id: z.string().describe("The database ID returned by list_databases."),
        query: z.string().describe("The SQL query to execute."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMIT_BOUNDS.maxRows.max)
          .optional()
          .describe(`Maximum rows to return (default: ${MAX_ROWS}).`),
        timeout_ms: z
          .number()
          .int()
          .min(LIMIT_BOUNDS.timeoutMs.min)
          .max(LIMIT_BOUNDS.timeoutMs.max)
          .optional()
          .describe(
            `Maximum time to wait for the database, in milliseconds (${LIMIT_BOUNDS.timeoutMs.min}-${LIMIT_BOUNDS.timeoutMs.max}). Defaults to the global policy's timeout. Raise it only for analytical queries that are known to be slow.`,
          ),
        include_total: z
          .boolean()
          .optional()
          .describe(
            "Also return total_rows, the count of every matching row. This runs the query a second time under the same timeout, so it doubles the wait. Use it when the total matters.",
          ),
      },
    },
    async ({ database_id, query, limit, timeout_ms, include_total }) => {
      try {
        const { payload, isError } = await executeReadQuery(database_id, query, {
          limit,
          timeoutMs: timeout_ms,
          includeTotal: include_total,
        });
        logToolCall("execute_read_query", isError ? "error" : "success", database_id, {
          database_id,
          query,
          limit,
          timeout_ms,
          include_total,
        });
        return {
          ...(isError ? { isError: true } : {}),
          content: [{ type: "text", text: JSON.stringify(payload) }],
        };
      } catch (err) {
        logToolCall("execute_read_query", "error", database_id, { database_id, query, limit });
        // Never echo a raw driver error: it can contain row values.
        console.error(
          "[MCP] execute_read_query failed",
          err instanceof Error ? err.name : "unknown",
        );
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "The query could not be run.",
                hint: "Check the database_id with list_databases and try again. If it keeps failing, ask the user to test the connection in DB MCP.",
              }),
            },
          ],
        };
      }
    },
  );
}

// ---------------------------------------------------------------------------
// HTTP transport — stateless, one server+transport per request (no session map)
// ---------------------------------------------------------------------------

async function readJsonBody(req: Request): Promise<unknown> {
  if (req.method !== "POST") return undefined;
  try {
    return (await req.clone().json()) as unknown;
  } catch {
    return undefined; // The transport reports the parse error.
  }
}

export async function handleMcpRequest(req: Request): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    // no sessionIdGenerator = stateless mode; survives server restarts cleanly
  });

  const server = new McpServer(
    { name: "db-mcp", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerTools(server);
  await server.connect(transport);

  const body = await readJsonBody(req);
  const initializing = clientFromInitialize(body);
  const client =
    initializing ??
    decodeSessionId(req.headers.get("mcp-session-id")) ??
    clientFromUserAgent(req.headers.get("user-agent"));
  const response = await runWithMcpClient(client, () =>
    transport.handleRequest(req, body === undefined ? undefined : { parsedBody: body }),
  );
  if (!initializing || !response.ok) return response;

  // Hand the client a session id that names it, so its later requests can be attributed.
  const headers = new Headers(response.headers);
  headers.set("mcp-session-id", encodeSessionId(initializing));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
