import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { matchKnownClient } from "./clientCatalog.ts";

// ---------------------------------------------------------------------------
// Which AI client made an MCP request.
//
// The server is stateless, but clients name themselves once, in the `initialize` request
// (clientInfo). That name is carried in the Mcp-Session-Id header the server returns, which every
// spec-compliant client sends back on its later requests. Because the name lives in the header
// rather than in server memory, it survives restarts. Clients that never send the header fall
// back to their User-Agent.
//
// The name is self-reported: any local process can claim to be any client. It identifies the
// tool for the activity log, not the caller for access control.
// ---------------------------------------------------------------------------

export interface McpClientIdentity {
  name: string;
  version: string | null;
}

const MAX_NAME_LENGTH = 64;
const MAX_VERSION_LENGTH = 32;
const MAX_SESSION_ID_LENGTH = 512;
const SESSION_PREFIX = "c1";

const storage = new AsyncLocalStorage<McpClientIdentity | null>();

/** The AI client of the MCP request being handled, or null outside a request or when unknown. */
export function currentMcpClient(): McpClientIdentity | null {
  return storage.getStore() ?? null;
}

export function runWithMcpClient<T>(client: McpClientIdentity | null, fn: () => T): T {
  return storage.run(client, fn);
}

/** Keeps printable characters only and caps the length, so a name is safe to store and show. */
function clean(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  // oxlint-disable-next-line no-control-regex -- strip control characters from client-supplied text
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return text ? text.slice(0, maxLength) : null;
}

function normalizeClient(name: unknown, version: unknown): McpClientIdentity | null {
  const cleanName = clean(name, MAX_NAME_LENGTH);
  return cleanName ? { name: cleanName, version: clean(version, MAX_VERSION_LENGTH) } : null;
}

/** Session id for an initialized client: a random part plus the encoded client name. */
export function encodeSessionId(client: McpClientIdentity): string {
  const payload = Buffer.from(JSON.stringify([client.name, client.version])).toString("base64url");
  return `${SESSION_PREFIX}.${randomUUID().replaceAll("-", "")}.${payload}`;
}

export function decodeSessionId(sessionId: string | null): McpClientIdentity | null {
  if (!sessionId || sessionId.length > MAX_SESSION_ID_LENGTH) return null;
  const [prefix, , payload, ...rest] = sessionId.split(".");
  if (prefix !== SESSION_PREFIX || !payload || rest.length > 0) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(decoded)) return null;
    return normalizeClient(decoded[0], decoded[1]);
  } catch {
    return null;
  }
}

/** Known client named in a User-Agent such as "claude-code/2.0.1" or "opencode/1.0.0". */
export function clientFromUserAgent(userAgent: string | null): McpClientIdentity | null {
  if (!userAgent) return null;
  const known = matchKnownClient(userAgent);
  if (!known) return null;
  const version = userAgent.match(/\/(\d+(?:\.\d+)*)/)?.[1] ?? null;
  return { name: known.id, version };
}

type JsonRpcMessage = {
  method?: unknown;
  params?: { clientInfo?: { name?: unknown; version?: unknown } };
};

/** clientInfo from an `initialize` request body, if the body is one. */
export function clientFromInitialize(body: unknown): McpClientIdentity | null {
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcMessage[];
  const initialize = messages.find(
    (message) => typeof message === "object" && message?.method === "initialize",
  );
  if (!initialize) return null;
  const info = initialize.params?.clientInfo;
  return normalizeClient(info?.name, info?.version);
}
