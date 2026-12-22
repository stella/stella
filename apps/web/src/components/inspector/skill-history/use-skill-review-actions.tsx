import { useTranslations } from "use-intl";

import type { EntityAction } from "@stll/ui/entity-actions";
import { GitPullRequestIcon, PlusIcon } from "@stll/ui/icons";

import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

import {
  countOpenProposals,
  PROPOSAL_STATUS_LABEL_KEY,
} from "./skill-history.logic";
import type { SkillBodyReview } from "./use-skill-body-review";

/**
 * What a skill's "…" menu offers for its instructions. Proposals that wait
 * for a decision have their own place in the header, so the menu lists them
 * only while there is none.
 */
export const useSkillReviewActions = ({
  authorName,
  canManage,
  commenting,
  isProposable,
  openProposal,
  proposals,
  propose,
  toggleComments,
}: Pick<
  SkillBodyReview,
  | "authorName"
  | "canManage"
  | "commenting"
  | "isProposable"
  | "openProposal"
  | "proposals"
  | "propose"
  | "toggleComments"
>): EntityAction[] => {
  const t = useTranslations();
  const format = useFormatter();
  const actions: EntityAction[] = [
    {
      checked: commenting,
      label: t("skillHistory.comments"),
      onClick: toggleComments,
    },
  ];
  if (countOpenProposals(proposals) === 0) {
    actions.push({
      icon: <GitPullRequestIcon />,
      label: t("skillHistory.proposals"),
      submenu:
        proposals.length === 0
          ? [{ disabled: true, label: t("skillHistory.proposalsEmpty") }]
          : proposals.map((proposal) => ({
              label: [
                t(PROPOSAL_STATUS_LABEL_KEY[proposal.status]),
                authorName(proposal.authorId),
                format.dateTime(new Date(proposal.createdAt), {
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                  month: "short",
                }),
              ].join(" · "),
              onClick: () => openProposal(proposal.id),
            })),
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
