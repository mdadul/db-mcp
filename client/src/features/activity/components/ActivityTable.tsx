import { useVirtualizer } from "@tanstack/react-virtual";
import { ShieldCheck, ShieldX, X } from "lucide-react";
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { AiClientIcon } from "@/components/brand/AiClientIcon";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CATEGORY_LABELS, type PiiCategory } from "@/features/databases/types";

import type { ActivityItem } from "../api/activityApi";

const ROW_HEIGHT = 36;

function formatRelativeTime(value: string): string {
  const date = new Date(value);
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function StatusBadge({ status }: { status: string }) {
  if (status === "success") return null;
  const variant =
    status === "error" || status === "timeout" || status === "blocked" ? "destructive" : "outline";
  return (
    <Badge variant={variant} className="capitalize">
      {status}
    </Badge>
  );
}

type PrivacySummary = NonNullable<ActivityItem["privacy"]>;

/** True when the privacy policy changed what the AI client received. */
function dataProtected(privacy: PrivacySummary): boolean {
  return (
    privacy.masked_columns.length +
      privacy.hashed_columns.length +
      privacy.blocked_columns.length +
      privacy.blocked_nested_fields >
      0 || Object.keys(privacy.value_detections).length > 0
  );
}

function privacyAriaLabel(privacy: ActivityItem["privacy"]): string {
  if (!privacy) return "";
  if (privacy.rejected) return ", rejected by privacy policy";
  return dataProtected(privacy) ? ", data protected by privacy policy" : "";
}

/** Row marker: the policy refused the query, or protected some of its data. */
function PrivacyMarker({ privacy }: { privacy: ActivityItem["privacy"] }) {
  if (!privacy) return null;
  if (privacy.rejected) {
    return (
      <span title="Rejected by privacy policy" className="inline-flex text-danger">
        <ShieldX aria-hidden="true" className="size-3.5" />
      </span>
    );
  }
  if (!dataProtected(privacy)) return null;
  return (
    <span title="Data protected by privacy policy" className="inline-flex text-success">
      <ShieldCheck aria-hidden="true" className="size-3.5" />
    </span>
  );
}

function ColumnList({ names }: { names: string[] }) {
  return (
    <span className="flex flex-wrap gap-1">
      {names.map((name) => (
        <code key={name} className="rounded bg-muted px-1 py-0.5 font-mono text-ui-xs">
          {name}
        </code>
      ))}
    </span>
  );
}

const TRUNCATION_LABELS: Record<NonNullable<PrivacySummary["truncated_by"]>, string> = {
  rows: "Cut at the connection's row limit",
  response_size: "Cut at the connection's response size limit",
};

/** What the privacy policy did to one query. The log holds column names and counts only. */
function PrivacyDetails({ item }: { item: ActivityItem }) {
  const privacy = item.privacy;
  const detections = Object.entries(privacy?.value_detections ?? {}) as [PiiCategory, number][];
  const rows: { label: string; value: ReactNode }[] = [];
  if (privacy && !privacy.rejected) {
    if (privacy.masked_columns.length > 0)
      rows.push({ label: "Masked", value: <ColumnList names={privacy.masked_columns} /> });
    if (privacy.hashed_columns.length > 0)
      rows.push({ label: "Hashed", value: <ColumnList names={privacy.hashed_columns} /> });
    if (privacy.blocked_columns.length > 0)
      rows.push({ label: "Blocked", value: <ColumnList names={privacy.blocked_columns} /> });
    if (privacy.masked_values > 0)
      rows.push({ label: "Values masked", value: privacy.masked_values.toLocaleString() });
    if (detections.length > 0)
      rows.push({
        label: "Found in other columns",
        value: detections
          .map(([category, count]) => `${CATEGORY_LABELS[category] ?? category}: ${count}`)
          .join(", "),
      });
    if (privacy.blocked_nested_fields > 0)
      rows.push({ label: "Blocked nested fields", value: privacy.blocked_nested_fields });
    if (privacy.truncated_by)
      rows.push({ label: "Results", value: TRUNCATION_LABELS[privacy.truncated_by] });
  }
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <p className="text-ui-sm">
        <span className="capitalize">{item.privacyMode ?? "Unknown"}</span> mode
      </p>
      {privacy?.rejected ? (
        <p className="text-ui-sm text-danger">
          The policy rejected this query before it ran. No data was returned.
        </p>
      ) : rows.length > 0 ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-ui-sm">
          {rows.map((row) => (
            <div key={row.label} className="contents">
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0">{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-ui-sm text-muted-foreground">No data was masked or blocked.</p>
      )}
      <p className="text-ui-xs text-muted-foreground">
        Only column names and counts are recorded, never the values.
      </p>
    </div>
  );
}

function SourceLabel({ item }: { item: ActivityItem }) {
  if (item.client) {
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1.5 text-ui-xs"
        title={item.client.label}
      >
        <AiClientIcon id={item.client.id} name={item.client.label} className="size-3.5" />
        <span className="truncate">{item.client.label}</span>
      </span>
    );
  }
  const labels: Record<string, string> = { mcp: "AI client", app: "You" };
  return (
    <span className="text-ui-xs text-muted-foreground">{labels[item.source] ?? item.source}</span>
  );
}

/** Client details for the side panel: the label, and the raw name and version it reported. */
function ClientDetail({ item }: { item: ActivityItem }) {
  const client = item.client;
  if (!client) {
    return (
      <span className="text-ui-sm text-muted-foreground">
        {item.source === "app" ? "You, in DB MCP" : "Not reported by this AI client"}
      </span>
    );
  }
  const reported = [client.name, client.version].filter(Boolean).join(" ");
  return (
    <span className="flex flex-col gap-0.5">
      <span className="inline-flex items-center gap-2">
        <AiClientIcon id={client.id} name={client.label} className="size-4" />
        {client.label}
      </span>
      {reported !== client.label && (
        <span className="text-ui-xs text-muted-foreground">
          Reported as <code className="font-mono">{reported}</code>
        </span>
      )}
    </span>
  );
}

export function ActivityTable({ items }: { items: ActivityItem[] }) {
  const [selected, setSelected] = useState<ActivityItem | null>(null);
  const parentRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line react/incompatible-library -- React Compiler is not enabled; the virtualizer is read only in this component's render and never passed to memoized children
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });
  const rows = virtualizer.getVirtualItems();
  const columns =
    "grid-cols-[minmax(96px,0.7fr)_minmax(120px,0.9fr)_minmax(130px,1.1fr)_minmax(130px,1.2fr)_72px_64px_90px]";

  return (
    <>
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <div
          className={`hidden grid ${columns} h-8 items-center gap-2 border-b border-border bg-muted/40 px-3 text-ui-xs font-semibold text-muted-foreground sm:grid`}
        >
          <span>Time</span>
          <span>Client</span>
          <span>Tool</span>
          <span>Database</span>
          <span>Duration</span>
          <span>Rows</span>
          <span>Status</span>
        </div>
        <div
          ref={parentRef}
          className="max-h-[min(60vh,620px)] overflow-auto"
          role="group"
          aria-label="Activity events"
        >
          {items.length > 0 && (
            <div
              style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}
            >
              {rows.map((virtualRow) => {
                const item = items[virtualRow.index];
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-label={`${item.tool}${item.client ? ` by ${item.client.label}` : ""}, ${item.status}${privacyAriaLabel(item.privacy)}, ${formatRelativeTime(item.createdAt)}`}
                    onClick={() => setSelected(item)}
                    className={[
                      "absolute left-0 top-0 grid w-full grid-cols-[minmax(75px,0.8fr)_minmax(90px,1fr)_minmax(80px,0.8fr)] items-center gap-2 border-b border-border px-2 text-left text-ui-xs transition-colors hover:bg-muted/60 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring sm:grid-cols-[minmax(96px,0.7fr)_minmax(120px,0.9fr)_minmax(130px,1.1fr)_minmax(130px,1.2fr)_72px_64px_90px] sm:gap-2 sm:px-3 sm:text-ui-xs",
                      item.status !== "success" && "bg-danger-subtle/30",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    style={{
                      height: virtualRow.size,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <time
                      dateTime={item.createdAt}
                      title={new Date(item.createdAt).toLocaleString()}
                      className="truncate text-muted-foreground"
                    >
                      {formatRelativeTime(item.createdAt)}
                    </time>
                    <span className="hidden min-w-0 sm:inline-flex">
                      <SourceLabel item={item} />
                    </span>
                    <span className="truncate font-mono" title={item.tool}>
                      {item.tool}
                    </span>
                    <span
                      className="hidden truncate sm:inline-block"
                      title={item.databaseName ?? undefined}
                    >
                      {item.databaseName ?? <span className="text-muted-foreground">—</span>}
                    </span>
                    <span className="hidden font-mono text-muted-foreground sm:inline-block">
                      {item.durationMs === null ? "" : `${item.durationMs} ms`}
                    </span>
                    <span className="hidden font-mono text-muted-foreground sm:inline-block">
                      {item.rows ?? ""}
                    </span>
                    <span className="flex items-center gap-1.5">
                      <StatusBadge status={item.status} />
                      <PrivacyMarker privacy={item.privacy} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {items.length === 0 && (
          <p className="p-8 text-center text-ui-sm text-muted-foreground">
            No events match these filters.
          </p>
        )}
      </div>
      {selected && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/20"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setSelected(null);
          }}
        >
          <aside
            className="flex h-full w-full max-w-[420px] flex-col border-l border-border bg-popover shadow-xl"
            role="dialog"
            aria-modal="true"
            aria-label="Activity details"
          >
            <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-4">
              <div>
                <p className="text-ui font-semibold">Activity details</p>
                <p className="mt-1 text-ui-xs text-muted-foreground">
                  {new Date(selected.createdAt).toLocaleString()}
                </p>
              </div>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Close details"
                onClick={() => setSelected(null)}
              >
                <X />
              </Button>
            </div>
            <div className="flex-1 space-y-4 overflow-auto p-4">
              <Detail label={selected.source === "app" ? "Source" : "AI client"}>
                <ClientDetail item={selected} />
              </Detail>
              <Detail label="Tool">
                <code className="font-mono text-ui-xs">{selected.tool}</code>
              </Detail>
              <Detail label="Database">{selected.databaseName ?? "—"}</Detail>
              <Detail label="Status">
                <StatusBadge status={selected.status} />
              </Detail>
              <Detail label="Duration">
                {selected.durationMs === null ? "—" : `${selected.durationMs} ms`}
              </Detail>
              <Detail label="Rows returned">{selected.rows ?? "—"}</Detail>
              {selected.privacyMode && (
                <Detail label="Privacy">
                  <PrivacyDetails item={selected} />
                </Detail>
              )}
              {selected.error && (
                <Detail label="Error">
                  <pre className="whitespace-pre-wrap rounded-md border border-danger/30 bg-danger-subtle p-2 font-mono text-ui-xs text-destructive">
                    {selected.error}
                  </pre>
                </Detail>
              )}
              {selected.hint && (
                <Detail label="Hint">
                  <p className="text-ui-xs text-muted-foreground">{selected.hint}</p>
                </Detail>
              )}
              {selected.args && (
                <Detail label="Tool arguments">
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted p-2 font-mono text-ui-xs">
                    {formatArgs(selected.args)}
                  </pre>
                </Detail>
              )}
              {!selected.error && !selected.hint && !selected.args && !selected.privacyMode && (
                <p className="text-ui-xs text-muted-foreground">
                  No additional details were recorded for this event.
                </p>
              )}
            </div>
          </aside>
        </div>
      )}
    </>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-ui-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <div className="text-ui-sm">{children}</div>
    </div>
  );
}

function formatArgs(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value) as unknown, null, 2);
  } catch {
    return value;
  }
}
