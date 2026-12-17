import { useQuery } from "@tanstack/react-query";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import type { SkillEditAccess } from "./skill-history.logic";
import { skillEditAccess } from "./skill-history.logic";

/** A stale tier must not leave the editing controls enabled after a failed refresh. */
export const useSkillEditAccess = (skillId: string): SkillEditAccess => {
  const user = useAuthenticatedUser();
  const detail = useQuery(
    skillDetailOptions(user.activeOrganizationId, user.id, skillId),
  );
  const detailView = queryView(detail);
  useQueryViewError(detailView, "useSkillEditAccess:query");
  if (detailView.type !== "items" || detailView.refetchError !== undefined) {
    return "none";
  }
  return skillEditAccess(detailView.items);
};
