import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { GitPullRequestIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@stll/ui/popover";
import { ReviewDecisionActions } from "@stll/ui/review-decision-actions";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useFormatter } from "@/i18n/formatting-context";
import { formatValidityDate } from "@/lib/statutes/statute-format";

import type {
  MemberNameLookup,
  SkillProposalDecision,
  SkillProposalDetail,
  SkillProposalStatus,
  SkillProposalSummary,
} from "./skill-history.logic";
import {
  isOpenProposalStatus,
  isReviewableProposalStatus,
  PROPOSAL_STATUS_LABEL_KEY,
  proposalBarActions,
} from "./skill-history.logic";

type ProposalMenuProps = {
  proposals: readonly SkillProposalSummary[];
  openProposalId: string | null;
  authorName: MemberNameLookup;
  onOpenProposal: (proposalId: string) => void;
};

/** Trigger + list of every proposal raised against the skill body. */
export const ProposalMenu = ({
  proposals,
  openProposalId,
  authorName,
  onOpenProposal,
}: ProposalMenuProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const openCount = proposals.filter((proposal) =>
    isOpenProposalStatus(proposal.status),
  ).length;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button size="xs" variant={openProposalId ? "outline" : "ghost"}>
            <GitPullRequestIcon className="size-3.5" />
            {t("skillHistory.proposals")}
            {openCount > 0 ? (
              <span className="bg-muted text-muted-foreground text-3xs ms-0.5 inline-flex min-w-4 items-center justify-center rounded-full px-1 font-medium tabular-nums">
                {format.number(openCount)}
              </span>
            ) : null}
          </Button>
        }
      />
      <PopoverContent align="start" className="w-80" padding="none">
        {proposals.length === 0 ? (
          <p className="text-muted-foreground px-3 py-2 text-xs">
            {t("skillHistory.proposalsEmpty")}
          </p>
        ) : (
          <ScrollArea className="max-h-72">
            <ul className="divide-y">
              {proposals.map((proposal) => (
                <li key={proposal.id}>
                  <Button
                    aria-current={
                      proposal.id === openProposalId ? "true" : undefined
                    }
                    className="h-auto flex-col items-start"
                    layout="wrap"
                    onClick={() => {
                      onOpenProposal(proposal.id);
                    }}
                    selected={proposal.id === openProposalId}
                    size="row"
                    variant="ghost"
                  >
                    <span className="flex w-full flex-col gap-0.5 font-normal">
                      <span className="flex items-center gap-1.5">
                        <ProposalStatusBadge proposal={proposal} />
                        <TruncatedText className="text-muted-foreground text-2xs">
                          {t("skillHistory.proposalMeta", {
                            author: authorName(proposal.authorId),
                            date: format.dateTime(
                              new Date(proposal.createdAt),
                              {
                                day: "numeric",
                                month: "short",
                              },
                            ),
                          })}
                        </TruncatedText>
                      </span>
                      <span className="text-foreground text-xs wrap-anywhere">
                        {proposal.summary === ""
                          ? t("skillHistory.proposalNoSummary")
                          : proposal.summary}
                      </span>
                      <span className="text-muted-foreground text-2xs">
                        {proposal.baseIsCurrent
                          ? t("skillHistory.basedOnCurrent")
                          : t("common.outOfDate")}
                      </span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
      </PopoverContent>
    </Popover>
  );
};

const ProposalStatusBadge = ({
  proposal: { status, publishAt },
}: {
  proposal: Pick<SkillProposalSummary, "status" | "publishAt">;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <ReviewStatusBadge tone={STATUS_TONE[status]} variant="solid">
      {t(PROPOSAL_STATUS_LABEL_KEY[status])}
      {status === "scheduled" && publishAt !== null && (
        <time dateTime={publishAt}>
          {formatValidityDate(publishAt, format)}
        </time>
      )}
    </ReviewStatusBadge>
  );
};

/** Where a proposal stands, on the product's shared review palette. Total over
 *  the status vocabulary, so a new status has to state its weight. */
const STATUS_TONE = {
  draft: "neutral",
  proposed: "warning",
  scheduled: "highlight",
  stale: "warning",
  accepted: "success",
  rejected: "neutral",
} as const satisfies Record<SkillProposalStatus, ReviewStatusTone>;

type ProposalActionBarProps = {
  proposal: Pick<
    SkillProposalDetail,
    | "status"
    | "summary"
    | "baseIsCurrent"
    | "baseSkillUpdatedAt"
    | "reviewPolicy"
    | "lawSignalId"
    | "publishAt"
    | "canSchedule"
    | "canReview"
  >;
  isAuthor: boolean;
  deciding: boolean;
  onSummaryChange: (summary: string) => void;
  onSubmitForReview: () => void;
  onDelete: () => void;
  onUpdateToCurrent: () => void;
  onDecide: (decision: SkillProposalDecision) => void;
  onBack: () => void;
};

/**
 * Actions for the proposal currently loaded in the editor. Everything but
 * "back to current" disappears once the proposal has been decided.
 */
export const ProposalActionBar = ({
  proposal,
  isAuthor,
  deciding,
  onSummaryChange,
  onSubmitForReview,
  onDelete,
  onUpdateToCurrent,
  onDecide,
  onBack,
}: ProposalActionBarProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const {
    status,
    baseIsCurrent,
    canReview,
    canSchedule,
    lawSignalId,
    publishAt,
  } = proposal;
  const [summary, setSummary] = useState(proposal.summary);
  const isOpen = isOpenProposalStatus(status);
  const lawChange = lawSignalId !== null;
  const actions = proposalBarActions({
    status,
    isAuthor,
    canManage: canReview,
    isStale: !baseIsCurrent,
    reviewPolicy: proposal.reviewPolicy,
    baseSkillUpdatedAt: proposal.baseSkillUpdatedAt,
    lawSignalId,
  });
  const blocked = !baseIsCurrent && !actions.updateToCurrent;
  const scheduleDate =
    canSchedule && actions.accept
      ? formatValidityDate(publishAt, format)
      : null;
  const applyingReason = t("docxReview.applyingReviewDecision");
  const immediateLabel = lawChange
    ? t("skillHistory.publishNow")
    : t("common.accept");

  return (
    <div className="bg-muted/40 flex flex-wrap items-center gap-2 border-b px-3 py-2">
      <ProposalStatusBadge proposal={proposal} />
      {blocked && isReviewableProposalStatus(status) && (
        <span className="text-warning-foreground text-xs">
          {proposal.baseSkillUpdatedAt === null
            ? t("common.outOfDate")
            : t("skillHistory.reviewResubmit")}
        </span>
      )}
      {isAuthor && isOpen ? (
        <Input
          aria-label={t("skillHistory.summaryLabel")}
          className="h-7 min-w-40 flex-1 text-xs"
          onChange={(event) => {
            setSummary(event.currentTarget.value);
            onSummaryChange(event.currentTarget.value);
          }}
          placeholder={t("skillHistory.summaryPlaceholder")}
          value={summary}
        />
      ) : (
        <TruncatedText
          className="text-muted-foreground flex-1 text-xs"
          render={<p />}
        >
          {summary === "" ? t("skillHistory.proposalNoSummary") : summary}
        </TruncatedText>
      )}
      {isAuthor && status === "draft" ? (
        <Button onClick={onSubmitForReview} size="xs">
          {t("skillHistory.submitForReview")}
        </Button>
      ) : null}
      {actions.updateToCurrent ? (
        <Button onClick={onUpdateToCurrent} size="xs" variant="outline">
          {t("skillHistory.updateToCurrent")}
        </Button>
      ) : null}
      {actions.reject ? (
        <>
          {scheduleDate !== null && (
            <Button
              disabled={deciding}
              disabledReason={applyingReason}
              onClick={() => onDecide("accepted")}
              size="xs"
              variant="outline"
            >
              {immediateLabel}
            </Button>
          )}
          <ReviewDecisionActions
            acceptLabel={
              scheduleDate === null
                ? immediateLabel
                : t("skillHistory.publishOn", { date: scheduleDate })
            }
            applyingReason={applyingReason}
            onAccept={
              !actions.accept
                ? undefined
                : () =>
                    onDecide(scheduleDate === null ? "accepted" : "scheduled")
            }
            onReject={() => onDecide("rejected")}
            rejectLabel={t("skillHistory.reject")}
            size="xs"
            state={deciding ? "applying" : "pending"}
          />
        </>
      ) : null}
      {isAuthor && isOpen ? (
        <Button onClick={onDelete} size="xs" variant="destructive-outline">
          {t("common.delete")}
        </Button>
      ) : null}
      <Button onClick={onBack} size="xs" variant="ghost">
        {t("skillHistory.backToCurrent")}
      </Button>
    </div>
  );
};
