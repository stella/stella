import { queryOptions } from "@tanstack/react-query";

import type { OrganizationAIProvider } from "@stll/ai-catalog";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import type { QueryOptionsInput } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type OrganizationAIConfigKey = {
  organizationId: string;
};

/** The answer covers the member's own computers, so it is theirs alone. */
type AIAvailabilityKey = OrganizationAIConfigKey & {
  userId: string;
};

export const aiConfigKeys = {
  all: ["organization-ai-config"] as const,
  defaultsPreview: ({
    organizationId,
    providers,
  }: OrganizationAIConfigKey & {
    providers: readonly OrganizationAIProvider[];
  }) =>
    ["organization-ai-defaults-preview", organizationId, providers] as const,
  byOrganization: ({ organizationId }: OrganizationAIConfigKey) => [
    ...aiConfigKeys.all,
    organizationId,
  ],
  availabilityByOrganization: ({ organizationId }: OrganizationAIConfigKey) =>
    ["organization-ai-availability", organizationId] as const,
  availability: ({ organizationId, userId }: AIAvailabilityKey) =>
    [
      ...aiConfigKeys.availabilityByOrganization({ organizationId }),
      userId,
    ] as const,
};

type AIConfigOptionsInput = QueryOptionsInput<OrganizationAIConfigKey>;
type AIAvailabilityOptionsInput = QueryOptionsInput<AIAvailabilityKey>;
type GetAIConfig = (typeof api)["organization-settings"]["ai-config"]["get"];

export type OrganizationAIConfig = NonNullable<
  Awaited<ReturnType<GetAIConfig>>["data"]
>;

type SaveAIConfig = (typeof api)["organization-settings"]["ai-config"]["post"];

/** What a save answers with: the stored configuration, always a configured
 *  one, without the settings the page saves on their own. */
export type SavedOrganizationAIConfig = NonNullable<
  Awaited<ReturnType<SaveAIConfig>>["data"]
>;

export const aiConfigOptions = ({ organizationId }: AIConfigOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: aiConfigKeys.byOrganization({ organizationId }),
      queryFn: async ({ signal }) => {
        const response = await api["organization-settings"]["ai-config"].get({
          fetch: { signal },
        });

        return unwrapApiResponse(response);
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

type AIDefaultsPreviewOptionsInput = QueryOptionsInput<
  OrganizationAIConfigKey & {
    providers: readonly OrganizationAIProvider[];
  }
>;

export const aiDefaultsPreviewOptions = ({
  organizationId,
  providers,
}: AIDefaultsPreviewOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: aiConfigKeys.defaultsPreview({ organizationId, providers }),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"]["ai-config"][
            "defaults-preview"
          ].post({ providers: [...providers] }, { fetch: { signal } }),
        ),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

type ComputerAnswer = Pick<
  OrganizationAIAvailability,
  "computer" | "computerActionKinds"
>;

/**
 * The answer as the endpoint gives it. What it says of the member's computers
 * is optional while API and web revisions overlap during a rolling deploy.
 * Remove once `computer` and `computerActionKinds` are part of the minimum
 * supported API contract.
 */
type AIAvailabilityAnswer = Omit<
  OrganizationAIAvailability,
  keyof ComputerAnswer
> &
  Partial<ComputerAnswer>;

/** An answer that says nothing of the member's computers leaves them unknown. */
const readAIAvailability = ({
  computer = { status: "unreadable" },
  computerActionKinds = [],
  ...answer
}: AIAvailabilityAnswer): OrganizationAIAvailability => ({
  ...answer,
  computer,
  computerActionKinds,
});

/** A computer connects or signs in within seconds, so "nothing runs" is short-lived. */
const NOTHING_RUNS_STALE_TIME_MS = 15_000;

/**
 * AI availability for any org member, regardless of admin
 * permissions on the full AI config; ai-config is admin-only. An AI action
 * asks `CapabilityAction`, `useAIActionAvailability` or `useAIKeyGate`, which
 * know what runs its kind: `available` alone speaks of cloud models only.
 */
export const aiAvailabilityOptions = ({
  organizationId,
  userId,
}: AIAvailabilityOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: aiConfigKeys.availability({ organizationId, userId }),
      queryFn: async ({ signal }) => {
        const response = await api["organization-settings"][
          "ai-availability"
        ].get({
          fetch: { signal },
        });

        return readAIAvailability(unwrapApiResponse(response));
      },
      staleTime: ({ state: { data } }) =>
        data === undefined || data.available || data.computer.status === "ready"
          ? ROUTE_QUERY_STALE_TIME_MS
          : NOTHING_RUNS_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

type UpdateCachedAIAvailabilityOptions = {
  current: OrganizationAIAvailability | undefined;
  instanceProvisioned?: boolean;
  orgConfigured: boolean;
};

/**
 * Reflect an AI config mutation without guessing server-derived availability.
 *
 * The deferred tier depends on the effective provider, model, and region. The
 * config mutations do not return that decision, so this transition preserves
 * the last server answer until the caller's invalidation refetches it. An
 * absent entry stays absent for the same reason.
 */
export const updateCachedAIAvailability = ({
  current,
  instanceProvisioned,
  orgConfigured,
}: UpdateCachedAIAvailabilityOptions):
  OrganizationAIAvailability | undefined => {
  if (current === undefined) {
    return current;
  }
  const nextInstanceProvisioned =
    instanceProvisioned ?? current.instanceProvisioned;

  return {
    ...current,
    available: nextInstanceProvisioned || orgConfigured,
    unavailableReason:
      nextInstanceProvisioned || orgConfigured
        ? null
        : "provider_not_configured",
    instanceProvisioned: nextInstanceProvisioned,
    orgConfigured,
  };
};
