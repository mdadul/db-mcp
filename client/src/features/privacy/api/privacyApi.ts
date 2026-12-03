import type { UpdatePrivacyInput } from "@server/privacy/policy.ts";
import type { PrivacyPolicyResponse } from "@server/privacy/store.ts";

import { getApiClient } from "@/api/client";
import { unwrap } from "@/api/unwrap";

export const privacyApi = {
  async get(): Promise<PrivacyPolicyResponse> {
    const client = await getApiClient();
    const response = await client.api.privacy.$get();
    return unwrap<PrivacyPolicyResponse>(response);
  },

  async update(input: UpdatePrivacyInput): Promise<PrivacyPolicyResponse> {
    const client = await getApiClient();
    const response = await client.api.privacy.$put({ json: input });
    return unwrap<PrivacyPolicyResponse>(response);
  },
};
