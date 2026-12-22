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

import { matchesSkillBuffers } from "@/components/inspector/skill-history/skill-file-buffers";
import type { useSkillWrites } from "@/components/inspector/skill-history/use-skill-writes";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

import type { SkillDetail } from "./skill-publish.logic";
import { syncSkillTabs } from "./sync-skill-tabs";

type SkillPublishingAction =
  | { type: "publish"; conflict: "keep_draft" | "refuse" }
  | { type: "discard" }
  /** Give up the changed instructions for the ones published meanwhile. */
  | { type: "take-published-instructions"; body: string };

export type UseSkillPublishingOptions = {
  detail: SkillDetail;
  /** The skill was replaced underneath the page's own editor. */
  onReplaced: () => void;
  /** Read the skill again; null when it could not be read. */
  reload: () => Promise<SkillDetail | null>;
  write: ReturnType<typeof useSkillWrites>;
};

/** An open editor holds text that is not saved yet. */
const hasUnsavedText = ({ body, id, resources }: SkillDetail) => {
  const stored = new Map(resources.map(({ content, path }) => [path, content]));
  stored.set(SKILL_FILE_NAME, body);
  return !matchesSkillBuffers(id, stored, new Set(stored.keys()));
};

/** Publish a skill, or give its unpublished changes up. */
export const useSkillPublishing = ({
  detail,
  onReplaced,
  reload,
  write,
}: UseSkillPublishingOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const skill = api.skills({ skillId: toSafeId<"agentSkill">(detail.id) });
  const { isPending, mutateAsync } = useMutation({
    mutationFn: resourceMutation({
      mutation: "settleSkillDraft",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (action: SkillPublishingAction) =>
        // Only the version on screen: the person decided about what they saw.
        write(async (expectedUpdatedAt) => {
          switch (action.type) {
            case "publish":
              return await invokeCapability("skills.publish", async (request) =>
                unwrapApiResponse(
                  await skill.publish.post(
                    { conflict: action.conflict, expectedUpdatedAt },
                    request,
                  ),
                ),
              );
            case "discard":
              return await invokeCapability(
                "skills.draft.delete",
                async (request) =>
                  unwrapApiResponse(
                    await skill.draft.delete({ expectedUpdatedAt }, request),
                  ),
              );
            case "take-published-instructions":
              return await invokeCapability("skills.update", async (request) =>
                unwrapApiResponse(
                  await skill.patch(
                    { body: action.body, expectedUpdatedAt },
                    request,
                  ),
                ),
              );
            default:
              action satisfies never;
              return panic("Unhandled publishing action");
          }
        }, detail.updatedAt),
    }),
    onSuccess: async (_saved, action) => {
      const current = await reload();
      if (current !== null) {
        syncSkillTabs(detail.id, current);
      }
      if (action.type !== "publish") {
        // The editor starts from the text just read: save against that one.
        await write(async () => await Promise.resolve(current));
        onReplaced();
        return;
      }
      stellaToast.add({
        type: "success",
        title: t("knowledge.agentSkills.publishing.published"),
      });
    },
    onError: async (error) => {
      const code = APIError.is(error) ? error.code : undefined;
      // The review on screen is out of date: show what is there now.
      await reload();
      switch (code) {
        case SKILL_DRAFT_CONFLICT_CODE:
        case SKILL_NOTHING_TO_PUBLISH_CODE:
          return;
        case API_VERSION_CONFLICT_ERROR_CODE:
          notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
          return;
        case SKILL_NAME_TAKEN_CODE:
          notifyUserProblem(
            "expected",
            t("knowledge.agentSkills.importFailureNameConflict"),
          );
          return;
        default:
          notifyUserError(error, t("common.unexpectedError"));
      }
    },
  });
  return {
    pending: isPending,
    /** Whether it was done; a failure is already on screen. */
    run: async (action: SkillPublishingAction): Promise<boolean> => {
      if (hasUnsavedText(detail)) {
        notifyUserProblem("expected", t("common.saving"));
        return false;
      }
      return (
        await Result.tryPromise(async () => await mutateAsync(action))
      ).isOk();
    },
  };
};

export type SkillPublishing = ReturnType<typeof useSkillPublishing>;
