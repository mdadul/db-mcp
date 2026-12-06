import { Download } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/Dialog";
import { contrastFailures, invalidCssColors } from "@/theme/contrast";
import {
  pickThemeVariant,
  themeSchema,
  type ThemeDefinition,
  type ThemeMode,
} from "@/theme/schema";

import { ContrastNotice } from "./ThemeNotices";
import { ThemePreview } from "./ThemePreview";

/** Paste a theme JSON document, check it, and install it. */
export function ImportThemeDialog({
  open,
  onOpenChange,
  themes,
  previewMode,
  onInstall,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Themes already installed or built in, used to reject duplicate ids. */
  themes: readonly ThemeDefinition[];
  previewMode: ThemeMode;
  onInstall: (theme: ThemeDefinition) => Promise<void>;
}) {
  const [themeJson, setThemeJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const parsedTheme = useMemo(() => parseThemeJson(themeJson), [themeJson]);
  const importTheme = parsedTheme?.success ? parsedTheme.data : undefined;
  const duplicateId = importTheme ? themes.some((theme) => theme.id === importTheme.id) : false;
  const contrastWarnings = importTheme ? contrastFailures(importTheme) : [];
  const invalidThemeColors = importTheme ? invalidCssColors(importTheme) : [];

  const submit = async () => {
    if (!importTheme) return;
    setBusy(true);
    try {
      await onInstall(importTheme);
      onOpenChange(false);
      setThemeJson("");
      setError("");
    } catch (installError) {
      setError(installError instanceof Error ? installError.message : "Could not install theme");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setError("");
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-[640px] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import a custom theme</DialogTitle>
          <DialogDescription>
            Paste a theme JSON document. It stays on this device.
          </DialogDescription>
        </DialogHeader>
        <textarea
          data-selectable="true"
          aria-label="Theme JSON"
          value={themeJson}
          onChange={(event) => {
            setThemeJson(event.target.value);
            setError("");
          }}
          placeholder={'{\n  "id": "my-theme",\n  "name": "My Theme",\n  ...\n}'}
          className="min-h-48 w-full resize-y rounded-md border border-border-strong bg-background p-3 font-mono text-ui-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {parsedTheme && !parsedTheme.success && (
          <div
            role="alert"
            className="rounded-md border border-danger/30 bg-danger-subtle px-3 py-2 text-ui-xs text-danger"
          >
            {parsedTheme.error.issues.slice(0, 5).map((issue) => (
              <p key={issue.message}>{issue.message}</p>
            ))}
          </div>
        )}
        {duplicateId && (
          <p role="alert" className="text-ui-xs text-danger">
            A theme with this id is already installed. Use a unique id.
          </p>
        )}
        {importTheme && (
          <>
            <ThemePreview variant={pickThemeVariant(importTheme, previewMode)} />
            <ContrastNotice failures={contrastWarnings} />
          </>
        )}
        {error && (
          <p role="alert" className="text-ui-xs text-danger">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!importTheme || invalidThemeColors.length > 0 || duplicateId || busy}
            onClick={() => void submit()}
          >
            <Download data-icon="inline-start" />
            {busy ? "Installing…" : "Install theme"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Undefined while empty. Otherwise a schema result, or a failure carrying the JSON parse error. */
function parseThemeJson(text: string) {
  if (!text.trim()) return undefined;
  try {
    return themeSchema.safeParse(JSON.parse(text));
  } catch (parseError) {
    return {
      success: false as const,
      error: {
        issues: [{ message: parseError instanceof Error ? parseError.message : "Invalid JSON" }],
      },
    };
  }
}
