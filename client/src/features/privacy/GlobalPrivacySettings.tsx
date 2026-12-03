import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/Button";
import { SettingsGroup } from "@/components/ui/SettingsGroup";
import { PrivacyControls } from "@/features/databases/privacy/PrivacyControls";
import {
  buildPrivacyInput,
  draftFromPolicy,
  type PrivacyDraft,
  type PrivacyErrors,
} from "@/features/databases/privacy/privacyDraft";

import { privacyApi } from "./api/privacyApi";

export function GlobalPrivacySettings() {
  const queryClient = useQueryClient();
  const policyQuery = useQuery({ queryKey: ["privacy"], queryFn: privacyApi.get });

  if (policyQuery.isLoading) {
    return (
      <p className="rounded-md border border-border p-3.5 text-ui-sm text-muted-foreground">
        Loading privacy policy…
      </p>
    );
  }
  if (policyQuery.isError) {
    return (
      <div
        role="alert"
        className="rounded-md border border-danger/30 bg-danger-subtle p-3.5 text-ui-sm text-danger"
      >
        Could not load the AI privacy policy: {policyQuery.error.message}
        <Button
          variant="outline"
          size="sm"
          className="ml-3"
          onClick={() => void policyQuery.refetch()}
        >
          Retry
        </Button>
      </div>
    );
  }
  if (!policyQuery.data) {
    return (
      <p className="rounded-md border border-border p-3.5 text-ui-sm text-muted-foreground">
        Loading privacy policy…
      </p>
    );
  }

  return (
    <PolicyEditor
      key={policyQuery.data.updatedAt ?? "strict-default"}
      savedDraft={draftFromPolicy(policyQuery.data.policy)}
      onSave={async (input) => {
        await privacyApi.update(input);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["privacy"] }),
          queryClient.invalidateQueries({ queryKey: ["databases"] }),
        ]);
      }}
    />
  );
}

function PolicyEditor({
  savedDraft,
  onSave,
}: {
  savedDraft: PrivacyDraft;
  onSave: (input: NonNullable<ReturnType<typeof buildPrivacyInput>["input"]>) => Promise<void>;
}) {
  const [draft, setDraft] = useState(savedDraft);
  const [saved, setSaved] = useState(savedDraft);
  const [errors, setErrors] = useState<PrivacyErrors>({});
  const [saving, setSaving] = useState(false);
  const isDirty = JSON.stringify(fingerprint(draft)) !== JSON.stringify(fingerprint(saved));

  useEffect(() => {
    if (!isDirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isDirty]);

  const changeDraft = (next: PrivacyDraft) => {
    setDraft(next);
    if (Object.keys(errors).length > 0) setErrors(buildPrivacyInput(next).errors);
  };

  const save = async () => {
    const result = buildPrivacyInput(draft);
    setErrors(result.errors);
    if (!result.input) return;
    setSaving(true);
    try {
      await onSave(result.input);
      setSaved(draft);
      toast.success("AI privacy policy saved");
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : "Could not save AI privacy policy");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup>
      <PrivacyControls value={draft} errors={errors} onChange={changeDraft} />
      {isDirty && (
        <div className="sticky bottom-2 z-10 flex items-center justify-between gap-3 rounded-md border border-border bg-surface-raised p-3 shadow-lg">
          <p className="text-ui-sm text-muted-foreground">Unsaved privacy policy changes</p>
          <div className="flex shrink-0 gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setDraft(saved);
                setErrors({});
              }}
              disabled={saving}
            >
              Discard
            </Button>
            <Button type="button" size="sm" onClick={() => void save()} disabled={saving}>
              {saving ? "Saving…" : "Save policy"}
            </Button>
          </div>
        </div>
      )}
    </SettingsGroup>
  );
}

function fingerprint(draft: PrivacyDraft): unknown {
  return {
    mode: draft.mode,
    restrictMaskedColumns: draft.restrictMaskedColumns,
    categoryActions: draft.categoryActions,
    hiddenTables: draft.hiddenTables.map(({ name }) => name),
    columnRules: draft.columnRules.map(({ table, column, action }) => ({ table, column, action })),
    limits: draft.limits,
  };
}
