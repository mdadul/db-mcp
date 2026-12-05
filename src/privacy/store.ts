import { db } from "@server/db/client.ts";
import { privacyPolicy } from "@server/db/schema.ts";
import { eq } from "drizzle-orm";

import { policyFromStorage, type PrivacyPolicy, type UpdatePrivacyInput } from "./policy.ts";

/** Response of GET/PUT /api/privacy. Option lists live in ./constants.ts. */
export interface PrivacyPolicyResponse {
  policy: PrivacyPolicy;
  updatedAt: string | null;
}

function toResponse(row?: typeof privacyPolicy.$inferSelect): PrivacyPolicyResponse {
  return {
    policy: policyFromStorage(row?.mode ?? "strict", row?.settings ?? null),
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

/** Reads the one policy shared by all connections; an absent row means Strict defaults. */
export async function getGlobalPolicy(): Promise<PrivacyPolicy> {
  const [row] = await db.select().from(privacyPolicy).where(eq(privacyPolicy.id, 1));
  return policyFromStorage(row?.mode ?? "strict", row?.settings ?? null);
}

export async function getPrivacyPolicy(): Promise<PrivacyPolicyResponse> {
  const [row] = await db.select().from(privacyPolicy).where(eq(privacyPolicy.id, 1));
  return toResponse(row);
}

export async function updatePrivacyPolicy(
  input: UpdatePrivacyInput,
): Promise<PrivacyPolicyResponse> {
  const settings = {
    categoryActions: input.categoryActions,
    columnRules: input.columnRules,
    hiddenTables: input.hiddenTables,
    restrictMaskedColumns: input.restrictMaskedColumns,
    limits: input.limits,
  };
  const [row] = await db
    .insert(privacyPolicy)
    .values({
      id: 1,
      mode: input.mode,
      settings: JSON.stringify(settings),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: privacyPolicy.id,
      set: { mode: input.mode, settings: JSON.stringify(settings), updatedAt: new Date() },
    })
    .returning();
  return toResponse(row);
}
