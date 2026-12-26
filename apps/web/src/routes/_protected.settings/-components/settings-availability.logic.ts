import type { ChatLocalRunReadiness } from "@stll/api-contract/chat-run-target";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import type { OrganizationSsoSettingsResponse } from "@stll/api-contract/sso";
import type { PermissionInput } from "@stll/permissions";

import type { QueryView } from "@/lib/query-view.logic";

/*
 * What some settings are shown for, decided once: the page that draws them
 * and the settings search, which must not offer what the page leaves out,
 * both ask here.
 */

/** Who gets the action that deletes the organization. */
export const DELETE_ORGANIZATION = {
  organization: ["delete"],
} satisfies PermissionInput;

/** Provider settings show only on a confirmed answer that admits them. */
export const showsProviderSettings = (
  view: QueryView<OrganizationAIAvailability, Error>,
): boolean =>
  view.type === "items" &&
  view.refetchError === undefined &&
  view.items.providerConfiguration === "allowed";

/** The local run ceiling is for a person who can run chats on a computer. */
export const offersLocalRuns = (
  view: QueryView<ChatLocalRunReadiness, Error>,
): boolean => view.type === "items" && view.items.status === "enabled";

/** Domains and member sync belong to a connected sign-in provider. */
export const hasSsoProvider = ({
  providers,
}: Pick<OrganizationSsoSettingsResponse, "providers">): boolean =>
  providers.length > 0;
