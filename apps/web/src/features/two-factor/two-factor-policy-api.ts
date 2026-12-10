import type { OrganizationTwoFactorRequirement } from "@stll/api-contract/two-factor-policy";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";

/** The organization's two-factor settings page reads and writes this key. */
export const TWO_FACTOR_SETTINGS_QUERY_KEY = [
  "org-two-factor-settings",
] as const;

export const fetchOrgTwoFactorSettings = async (signal?: AbortSignal) =>
  unwrapApiResponse(
    await api["organization-settings"]["two-factor"].get(
      signal ? { fetch: { signal } } : undefined,
    ),
  );

// Neither write is an agent capability: an agent must not loosen how its own
// principal signs in.
export const saveOrgTwoFactorRequirement = async (
  requirement: OrganizationTwoFactorRequirement,
) =>
  await invokeAppOnlyWrite(
    "organization-settings.two-factor.policy.put",
    async () =>
      unwrapApiResponse(
        await api["organization-settings"]["two-factor"].policy.put({
          requirement,
        }),
      ),
  );

export const resetOrgMemberTwoFactor = async (memberId: string) =>
  await invokeAppOnlyWrite(
    "organization-settings.two-factor.members.reset.post",
    async () =>
      unwrapApiResponse(
        await api["organization-settings"]["two-factor"]
          .members({ memberId })
          .reset.post(),
      ),
  );
