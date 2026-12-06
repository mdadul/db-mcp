import { WCAG_AA_TEXT_RATIO, type ContrastFinding } from "@/theme/contrast";

/** Caps how many failing pairs the notice lists before summarizing the rest. */
const MAX_LISTED_PAIRS = 6;

/**
 * Warns about text-contrast pairs below WCAG AA, or confirms that the checked pairs pass.
 * Render it only for a theme that has already passed schema validation.
 */
export function ContrastNotice({ failures }: { failures: ContrastFinding[] }) {
  if (failures.length === 0) {
    return (
      <p className="text-ui-xs text-success">
        Text contrast passes WCAG AA for the checked background pairs.
      </p>
    );
  }
  return (
    <div
      role="status"
      className="rounded-md border border-warning/30 bg-warning-subtle px-3 py-2 text-ui-xs text-warning"
    >
      <p className="font-medium">Some text colors do not meet WCAG AA ({WCAG_AA_TEXT_RATIO}:1).</p>
      {failures.slice(0, MAX_LISTED_PAIRS).map((finding) => (
        <p key={`${finding.variant}-${finding.pair}`}>
          {finding.variant}: {finding.pair} — {finding.ratio?.toFixed(2) ?? "unknown"}:1
        </p>
      ))}
    </div>
  );
}
