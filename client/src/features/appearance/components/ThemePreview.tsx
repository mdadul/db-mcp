import type { CSSProperties } from "react";

import type { ThemeVariant } from "@/theme/schema";

/** Miniature app mock drawn with one theme variant's tokens. */
export function ThemePreview({ variant: themeVariant }: { variant: ThemeVariant }) {
  const tokens = themeVariant.tokens;
  const style = Object.fromEntries(
    Object.entries(tokens).map(([name, value]) => [`--${name}`, value]),
  ) as CSSProperties;
  const charts = themeVariant.chart;
  return (
    <div
      aria-hidden="true"
      className="flex h-[92px] overflow-hidden rounded border"
      style={{ ...style, background: "var(--background)", borderColor: "var(--border)" }}
    >
      <div
        className="w-1/5 shrink-0 p-1.5"
        style={{ background: "var(--sidebar)", borderRight: "1px solid var(--border)" }}
      >
        <div className="mb-2 h-1 w-6 rounded" style={{ background: "var(--text-muted)" }} />
        <div className="mb-1 h-1 w-full rounded" style={{ background: "var(--accent-subtle)" }} />
        <div className="h-1 w-4/5 rounded" style={{ background: "var(--border-strong)" }} />
      </div>
      <div className="min-w-0 flex-1 p-1.5">
        <div
          className="mb-1.5 flex h-3 items-center justify-between border-b pb-1"
          style={{ borderColor: "var(--border)" }}
        >
          <div className="h-1 w-10 rounded" style={{ background: "var(--text-muted)" }} />
          <div
            className="h-3 w-8 rounded-sm"
            style={{ background: "var(--accent)", color: "var(--accent-foreground)" }}
          />
        </div>
        <div className="space-y-1">
          {[0, 1, 2].map((row) => (
            <div
              key={row}
              className="flex h-3 items-center gap-1 rounded px-1"
              style={{ background: row === 1 ? "var(--accent-subtle)" : "var(--surface)" }}
            >
              <span className="h-1 w-1/3 rounded" style={{ background: "var(--text-muted)" }} />
              <span className="h-1 w-1/4 rounded" style={{ background: "var(--border-strong)" }} />
              <span className="h-1 w-1/5 rounded" style={{ background: "var(--text-subtle)" }} />
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex h-4 items-end gap-1">
          {charts.slice(0, 3).map((color, index) => (
            <span
              key={color}
              className="w-2 rounded-t-sm"
              style={{ height: `${6 + index * 3}px`, background: color }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
