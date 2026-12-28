import { useTranslations } from "use-intl";

import type { EntityAction } from "@stll/ui/entity-actions";
import { GitPullRequestIcon, PlusIcon } from "@stll/ui/icons";

import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

import type { SkillBodyReview } from "./use-skill-body-review";

type SkillReviewActionsOptions = {
  /** Opens the proposals and notes, where the header has no room for them. */
  onOpenReview: (() => void) | null;
};

/** What a skill's "…" menu offers for its instructions. */
export const useSkillReviewActions = (
  {
    canManage,
    isProposable,
    openCount,
    propose,
  }: Pick<
    SkillBodyReview,
    "canManage" | "isProposable" | "openCount" | "propose"
  >,
  { onOpenReview }: SkillReviewActionsOptions,
): EntityAction[] => {
  const t = useTranslations();
  const format = useFormatter();
  const actions: EntityAction[] = [];
  if (onOpenReview !== null) {
    actions.push({
      icon: <GitPullRequestIcon />,
      label: [
        t("skillHistory.proposals"),
        ...(openCount === 0 ? [] : [format.number(openCount)]),
      ].join(" · "),
      onClick: onOpenReview,
    });
  }
  if (isProposable && !canManage) {
    actions.push({
      icon: <PlusIcon />,
      label: t("skillHistory.proposeChange"),
      onClick: () => detached(propose(), "skill-history.propose"),
    });
  }
  return actions;
};
