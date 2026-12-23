import { useTranslations } from "use-intl";

import { ReviewStatusBadge } from "@stll/ui/review-status-badge";

import type { ActiveSkillChatContext } from "./inspector-active-skill";
import { useSkillView } from "./skill-history/use-skill-view";

type ChatDraftSkillNoteProps = {
  skill: ActiveSkillChatContext | undefined;
};

/** Says that a chat runs a skill with changes nobody else has yet. */
export const ChatDraftSkillNote = ({ skill }: ChatDraftSkillNoteProps) => {
  const t = useTranslations();
  const { detail, missing } = useSkillView({
    lookAtDraft: true,
    skillId: skill?.state === "draft" ? skill.skillId : undefined,
  });
  if (
    missing !== null ||
    detail.data === undefined ||
    (detail.data.publication === "published" && detail.data.draft === null)
  ) {
    return null;
  }
  return (
    <div className="flex justify-center px-4 py-1">
      <ReviewStatusBadge size="sm" tone="neutral">
        {t(
          detail.data.publication === "unpublished"
            ? "knowledge.agentSkills.publishing.notPublished"
            : "knowledge.agentSkills.publishing.chatUsesDraft",
        )}
      </ReviewStatusBadge>
    </div>
  );
};
