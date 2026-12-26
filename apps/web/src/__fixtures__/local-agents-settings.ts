import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import type { OrganizationSettings } from "@/queries/organization-settings";

/** An organization's settings for a member who may run turns on a computer,
 *  or may not. */
export const localAgentsSettings = (status: "enabled" | "hidden") =>
  ({
    ...citationCheckSettings("hidden"),
    declaredFeatureIds: [CALLER_FEATURE.localAgents.id],
    capabilities: { [CALLER_FEATURE.localAgents.id]: { status } },
  }) satisfies OrganizationSettings;
