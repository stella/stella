import { useQuery } from "@tanstack/react-query";

import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import type { SkillEditAccess } from "./skill-history.logic";
import { shownSkillState, skillEditAccess } from "./skill-history.logic";

type UseSkillViewOptions = {
  /** A reader asked to look at the unpublished changes. */
  lookAtDraft?: boolean;
  /** Undefined reads nothing. */
  skillId: string | undefined;
};

/**
 * The skill as the signed-in user is shown it, and what is not published yet.
 * The published copy is read only for someone who must see it instead.
 */
export const useSkillView = ({
  lookAtDraft = false,
  skillId,
}: UseSkillViewOptions) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const workingOptions = skillDetailOptions(
    activeOrganizationId,
    userId,
    skillId ?? "",
  );
  const publishedOptions = skillDetailOptions(
    activeOrganizationId,
    userId,
    skillId ?? "",
    "published",
  );
  const enabled = skillId !== undefined;
  const working = useQuery({ ...workingOptions, enabled });
  const workingView = queryView(working);
  useQueryViewError(workingView, "useSkillView:query");
  const role = queryView(useQuery({ ...roleOptions, enabled }));
  useQueryViewError(role, "useSkillView:query-2");
  const skill = workingView.type === "items" ? workingView.items : undefined;
  const access: SkillEditAccess =
    skill === undefined
      ? "none"
      : skillEditAccess({
          memberRole: role.type === "items" ? role.items : undefined,
          origin: skill.origin,
          ownerUserId: skill.userId,
          scope: skill.scope,
          userId,
        });
  const changes = skill?.draft ?? null;
  const state = shownSkillState({
    access,
    hasChanges: changes !== null,
    lookAtDraft,
  });
  const published = useQuery({
    ...publishedOptions,
    // Until the role is read, an editor would pass for a reader.
    enabled: state === "published" && role.type !== "pending",
  });
  useQueryViewError(queryView(published), "useSkillView:query-3");
  return {
    access,
    /** The unpublished changes, whichever copy is shown. */
    changes,
    detail: state === "published" ? published : working,
    state,
  };
};
