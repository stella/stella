import { useQuery } from "@tanstack/react-query";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isMissingResourceError } from "@/lib/errors/route-resource";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { shownSkillState, skillReading } from "./skill-history.logic";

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
  const missing =
    working.isError && isMissingResourceError(working.error)
      ? ({
          type: "error",
          error: working.error,
          retry: working.refetch,
        } as const)
      : null;
  const skill = workingView.type === "items" ? workingView.items : undefined;
  const access = skill?.editAccess ?? "none";
  const changes = skill?.draft ?? null;
  const state = shownSkillState({
    access,
    hasChanges: changes !== null,
    lookAtDraft,
  });
  const published = useQuery({
    ...publishedOptions,
    enabled: state === "published",
  });
  useQueryViewError(queryView(published), "useSkillView:query-2");
  return {
    access,
    /** The unpublished changes, whichever copy is shown. */
    changes,
    detail: state === "published" ? published : working,
    /**
     * The skill is gone, or no longer this person's to open. The last copy
     * read may still be in `detail`: nothing of it is shown.
     */
    missing,
    /** The copy this person reads; undefined until the skill is read. */
    reading:
      skill === undefined
        ? undefined
        : skillReading({ access, hasChanges: changes !== null, lookAtDraft }),
    state,
  };
};
