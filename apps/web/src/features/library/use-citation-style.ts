import { useQuery } from "@tanstack/react-query";

import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { citationStyleInUse } from "@stll/citations/citation-style";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";

/**
 * The style the organization's books are cited in: the chosen one, else that
 * of its practice jurisdiction. Null while the settings are not known.
 */
export const useCitationStyle = (): ReleasedCitationStyleId | null => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const view = queryView(
    useQuery(organizationSettingsOptions({ organizationId, userId })),
  );
  return view.type === "items" ? citationStyleInUse(view.items) : null;
};
