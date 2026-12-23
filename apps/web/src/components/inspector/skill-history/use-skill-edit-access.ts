import { useQuery } from "@tanstack/react-query";

import type { SkillEditAccess } from "@stll/api-contract";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/**
 * The signed-in user's edit access to a skill. Reads as `"none"` until the
 * skill has loaded, so no affordance renders that the server would then
 * refuse.
 */
export const useSkillEditAccess = (skillId: string): SkillEditAccess => {
  const user = useAuthenticatedUser();
  const detail = useQuery(
    skillDetailOptions(user.activeOrganizationId, user.id, skillId),
  );
  const detailView = queryView(detail);
  useQueryViewError(detailView, "useSkillEditAccess:query");
  return detailView.type === "items" && detailView.refetchError === undefined
    ? detailView.items.editAccess
    : "none";
};
