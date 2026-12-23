import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_DRAFT_CONFLICT_CODE,
  SKILL_NAME_TAKEN_CODE,
  SKILL_NOTHING_TO_PUBLISH_CODE,
} from "@stll/api-contract";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import { stellaToast } from "@stll/ui/toast";

import { writeSkillCopy } from "@/components/inspector/skill-history/skill-text-owner";
import { useReadSkillAgain } from "@/components/inspector/skill-history/use-read-skill-again";
import {
  hasTextConflict,
  type SkillText,
} from "@/components/inspector/skill-history/use-skill-text";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

import { hasOpenSkillTabs } from "./sync-skill-tabs";

type SkillPublishingAction =
  | { type: "publish"; conflict: "keep_draft" | "refuse" }
  | { type: "discard" }
  /** Give up the changed instructions for the ones published meanwhile. */
  | { type: "take-published-instructions"; body: string };

/** What the person typed where the decision is made, saved or given up. */
export type SkillTypedWork = {
  discard: () => void;
  /** False when some of it could not be saved, which is told already. */
  settle: () => Promise<boolean>;
};

export type UseSkillPublishingOptions = {
  /** The copy the person decides about. */
  copyVersion: string;
  /**
   * What the decision covers: the skill as it stands, with everything saved
   * here since it was read, or nothing but the changes that were reviewed.
   */
  decidedOn: "current-text" | "reviewed-changes";
  skillId: string;
  text: SkillText;
  /** The skill's text alone, or with whatever else the page lets people type. */
  typed: SkillTypedWork;
};

/** Publish a skill, or give its unpublished changes up. */
export const useSkillPublishing = ({
  copyVersion,
  decidedOn,
  skillId,
  text: { owner },
  typed,
}: UseSkillPublishingOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId } = useAuthenticatedUser();
  const readAgain = useReadSkillAgain(skillId);
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
  // Everything on screen about the skill is read again before the outcome is
  // told, and its open files are brought up to it.
  const reload = async () => {
    await Promise.all(
      [
        knowledgeKeys.skills.all(activeOrganizationId),
        catalogueKeys.all(activeOrganizationId),
      ].map(
        async (queryKey) => await queryClient.invalidateQueries({ queryKey }),
      ),
    );
    if (hasOpenSkillTabs(skillId)) {
      await readAgain();
    }
  };
  const writeCopy = async <T extends { copyVersion: string }>(
    send: (expectedCopyVersion: string) => Promise<T>,
    replaced?: "all" | readonly string[],
  ) =>
    await writeSkillCopy(owner, send, {
      base: copyVersion,
      exact: decidedOn === "reviewed-changes",
      replaced,
    });
  const { isPending, mutateAsync } = useMutation({
    mutationFn: resourceMutation({
      mutation: "settleSkillDraft",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (action: SkillPublishingAction) => {
        switch (action.type) {
          case "publish":
            return await writeCopy(
              async (expectedCopyVersion) =>
                await invokeCapability("skills.publish", async (request) =>
                  unwrapApiResponse(
                    await skill.publish.post(
                      { conflict: action.conflict, expectedCopyVersion },
                      request,
                    ),
                  ),
                ),
            );
          case "discard":
            return await writeCopy(async (expectedCopyVersion) => {
              const saved = await invokeCapability(
                "skills.draft.delete",
                async (request) =>
                  unwrapApiResponse(
                    await skill.draft.delete({ expectedCopyVersion }, request),
                  ),
              );
              // What was not saved yet belonged to the changes given up.
              typed.discard();
              return saved;
            }, "all");
          case "take-published-instructions":
            return await writeCopy(
              async (expectedCopyVersion) => {
                const saved = await invokeCapability(
                  "skills.update",
                  async (request) =>
                    unwrapApiResponse(
                      await skill.patch(
                        { body: action.body, expectedCopyVersion },
                        request,
                      ),
                    ),
                );
                owner.discard(SKILL_FILE_NAME);
                return saved;
              },
              [SKILL_FILE_NAME],
            );
          default:
            action satisfies never;
            return panic("Unhandled publishing action");
        }
      },
    }),
    onSuccess: async (_saved, action: SkillPublishingAction) => {
      await reload();
      if (action.type === "publish") {
        stellaToast.add({
          type: "success",
          title: t("knowledge.agentSkills.publishing.published"),
        });
      }
    },
    onError: async (error) => {
      const code = APIError.is(error) ? error.code : undefined;
      // The review on screen is out of date: show what is there now.
      await reload();
      if (
        code === SKILL_DRAFT_CONFLICT_CODE ||
        code === SKILL_NOTHING_TO_PUBLISH_CODE
      ) {
        return;
      }
      if (code === API_VERSION_CONFLICT_ERROR_CODE) {
        notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
        return;
      }
      if (code === SKILL_NAME_TAKEN_CODE) {
        notifyUserProblem(
          "expected",
          t("knowledge.agentSkills.importFailureNameConflict"),
        );
        return;
      }
      notifyUserError(error, t("common.unexpectedError"));
    },
  });
  // Nothing is decided over text that is still on its way. A failed save
  // tells of itself, except where only an open editor would show it.
  const settleTyped = async () => {
    const saved = await typed.settle();
    if (!saved && hasTextConflict({ unsaved: owner.getSnapshot() })) {
      notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
    }
    return saved;
  };
  return {
    pending: isPending,
    settleTyped,
    /** Whether it was done; a failure is already on screen. */
    run: async (action: SkillPublishingAction): Promise<boolean> => {
      if (action.type !== "discard" && !(await settleTyped())) {
        return false;
      }
      return (
        await Result.tryPromise(async () => await mutateAsync(action))
      ).isOk();
    },
  };
};
