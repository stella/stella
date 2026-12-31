import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { syncSkillTabs } from "@/components/skill-publishing/sync-skill-tabs";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { readUnlessOffline } from "@/lib/react-query";

/**
 * Reads the skill after something other than typing replaced its text, and
 * brings its open files up to it. Null when it could not be read: what is on
 * screen keeps its old version then, so nothing can be saved over the new
 * text by mistake.
 */
export const useReadSkillAgain = (skillId: string) => {
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  return async () => {
    const read = await Result.tryPromise(
      async () =>
        await readUnlessOffline(
          async () =>
            await queryClient.query({
              ...skillDetailOptions(activeOrganizationId, userId, skillId),
              staleTime: 0,
            }),
        ),
    );
    if (read.isErr()) {
      return null;
    }
    syncSkillTabs(skillId, read.value);
    return read.value;
  };
};
