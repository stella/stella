import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";

import { isProviderValue } from "@/components/ai-config-role-models.logic";
import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  aiAvailabilityOptions,
  aiConfigOptions,
} from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { resolveProviderKeyNeed } from "@/routes/_protected.settings/organization/-components/organization/ai-config-form.logic";
import type { ProviderKeyNeed } from "@/routes/_protected.settings/organization/-components/organization/ai-config-form.logic";

type AvailabilityAnswer = OrganizationAIAvailability | "reading" | undefined;

/** The answer, `reading` until it is in, `undefined` when the read failed.
 *  `current` says whether the last read gave it. */
const useAvailabilityAnswer = (
  waitForRefresh = false,
): {
  answer: AvailabilityAnswer;
  current: boolean;
} => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const query = useQuery(aiAvailabilityOptions({ organizationId, userId }));
  const view = queryView(query);
  useQueryViewError(view, "AIConfigForm:availability");
  switch (view.type) {
    case "items":
      return {
        answer:
          waitForRefresh && query.fetchStatus !== "idle"
            ? "reading"
            : view.items,
        current: view.refetchError === undefined,
      };
    case "pending":
      return { answer: "reading", current: true };
    case "empty":
    case "error":
      return { answer: undefined, current: true };
    default:
      view satisfies never;
      return panic("Unhandled AI availability view");
  }
};

/** What the organization's own provider keys mean for it (`ProviderKeyNeed`). */
export const useProviderKeyNeed = (configured: boolean): ProviderKeyNeed => {
  const { answer, current } = useAvailabilityAnswer(true);
  return resolveProviderKeyNeed({
    configured,
    availability:
      current &&
      !(typeof answer === "object" && answer.orgConfigured && !configured)
        ? answer
        : undefined,
  });
};

/** Whose models AI runs on: stella's, or the organization's own providers. */
export type OrganizationModelsSource =
  | { type: Exclude<ProviderKeyNeed, "ownKeys"> }
  | { type: "ownKeys"; providers: readonly ProviderValue[] };

export const useOrganizationModelsSource = (): OrganizationModelsSource => {
  const { activeOrganizationId: organizationId } = useAuthenticatedUser();
  const { answer: availability, current } = useAvailabilityAnswer();
  // Only an organization that may keep its own keys has any to read.
  const mayConfigure =
    typeof availability === "object" &&
    availability.providerConfiguration === "allowed";
  const config = queryView(
    useQuery({ ...aiConfigOptions({ organizationId }), enabled: mayConfigure }),
  );
  useQueryViewError(config, "useOrganizationModelsSource:config");
  // An older answer may no longer be true, so a failed read says it failed.
  if (
    !current ||
    (config.type === "items" && config.refetchError !== undefined)
  ) {
    return { type: "unknown" };
  }
  // A stored provider the settings no longer offer is not in use there either.
  const providers =
    config.type === "items" && config.items.configured
      ? config.items.providers
          .map(({ provider }) => provider)
          .filter(isProviderValue)
      : [];
  const need = resolveProviderKeyNeed({
    availability,
    configured: mayConfigure && providers.length > 0,
  });
  if (need === "ownKeys") {
    return { type: need, providers };
  }
  if (!mayConfigure) {
    return { type: need };
  }
  switch (config.type) {
    case "pending":
      return { type: "reading" };
    case "error":
    case "empty":
      return { type: "unknown" };
    case "items":
      return { type: need };
    default:
      config satisfies never;
      return panic("Unhandled AI config view");
  }
};
