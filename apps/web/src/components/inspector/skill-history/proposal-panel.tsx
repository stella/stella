import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { Input } from "@stll/ui/input";
import { ReviewDecisionActions } from "@stll/ui/review-decision-actions";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useFormatter } from "@/i18n/formatting-context";
import { harnessName } from "@/lib/ai-execution/harness-name";
import { describeUserError } from "@/lib/errors/user-toast";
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

type ProposalListProps = {
  proposals: readonly SkillProposalSummary[];
  openProposalId: string | null;
  authorName: MemberNameLookup;
  onOpenProposal: (proposalId: string) => void;
};

/** The proposals waiting for a decision, beside every one raised before. */
export const ProposalList = ({
  proposals,
  openProposalId,
  authorName,
  onOpenProposal,
}: ProposalListProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <ul className="divide-y">
      {proposals.map((proposal) => (
        <li key={proposal.id}>
          <Button
            aria-current={proposal.id === openProposalId ? "true" : undefined}
            className="h-auto flex-col items-start px-3"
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
                    date: format.dateTime(new Date(proposal.createdAt), {
                      day: "numeric",
                      month: "short",
                    }),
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

type ProposalTakeOverProps = {
  onTakeOver: () => void;
  state: SkillProposalDetail["takeOver"];
  takingOver: boolean;
};

/** Puts the proposed text into the draft, or says why it cannot go there. */
const ProposalTakeOver = ({
  onTakeOver,
  state,
  takingOver,
}: ProposalTakeOverProps) => {
  const t = useTranslations();
  switch (state) {
    case "available":
      return (
        <Button
          loading={takingOver}
          onClick={onTakeOver}
          size="xs"
          variant="outline"
        >
          {t("skillHistory.takeOver")}
        </Button>
      );
    case "taken":
      return (
        <span className="text-muted-foreground text-xs">
          {t("skillHistory.takenOver")}
        </span>
      );
    case "draft_changed":
      return (
        <p className="text-muted-foreground order-last w-full text-xs">
          {t("skillHistory.takeOverDraftChanged")}.{" "}
          {t("skillHistory.takeOverDraftChangedDescription")}
        </p>
      );
    // The bar already offers to bring an outdated proposal up to date.
    case "base_changed":
    case "decided":
    case "law_change":
    case "unchanged":
    case null:
      return null;
    default:
      state satisfies never;
      return panic("Unhandled proposal take-over state");
  }
};

/**
 * Where a law change suggestion was written. In the cloud it says so only
 * when a member's computer was meant to write it and did not. Undefined from
 * an API that does not say it yet.
 */
const ProposalWrittenOn = ({
  writtenOn,
}: {
  writtenOn: SkillProposalDetail["writtenOn"] | undefined;
}) => {
  const t = useTranslations();
  if (writtenOn === null || writtenOn === undefined) {
    return null;
  }
  const line = () => {
    switch (writtenOn.target) {
      case "desktop":
        return t("skillHistory.writtenOnMemberComputer", {
          harness: harnessName(writtenOn.harness),
        });
      case "cloud":
        return writtenOn.reason === "no_computer_answered"
          ? t("skillHistory.writtenInCloudInstead")
          : null;
      default:
        writtenOn satisfies never;
        return panic("Unknown place a proposal was written");
    }
  };
  const text = line();
  return text === null ? null : (
    <p className="text-muted-foreground order-last w-full text-xs">{text}</p>
  );
};

type ProposalActionBarProps = {
  proposal: Pick<
    SkillProposalDetail,
    | "writtenOn"
    | "status"
    | "summary"
    | "baseIsCurrent"
    | "lawSignalId"
    | "publishAt"
    | "canSchedule"
    | "canReview"
    | "takeOver"
  >;
  isAuthor: boolean;
  deciding: boolean;
  updatingBase?: boolean;
  takingOver?: boolean;
  onSummaryChange: (summary: string) => void;
  onSubmitForReview: () => void;
  onDelete: () => Promise<DestructiveConfirmOutcome>;
  onUpdateToCurrent: () => void;
  onTakeOver: () => void;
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
  updatingBase = false,
  takingOver = false,
  onSummaryChange,
  onSubmitForReview,
  onDelete,
  onUpdateToCurrent,
  onTakeOver,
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
  });
  const blocked = lawChange && !baseIsCurrent;
  const scheduleDate =
    canSchedule && actions.accept
      ? formatValidityDate(publishAt, format)
      : null;
  const applyingReason = t("docxReview.applyingReviewDecision");
  const immediateLabel = lawChange
    ? t("skillHistory.publishNow")
    : t("common.accept");

  return (
    <div className="bg-muted-subtle flex flex-wrap items-center gap-2 border-b px-3 py-2">
      <ProposalStatusBadge proposal={proposal} />
      {blocked && isReviewableProposalStatus(status) && (
        <span className="text-warning-foreground text-xs">
          {t("common.outOfDate")}
        </span>
      )}
      {isAuthor && isOpen ? (
        <Input
          aria-label={t("skillHistory.summaryLabel")}
          className="min-w-40 flex-1"
          onChange={(event) => {
            setSummary(event.currentTarget.value);
            onSummaryChange(event.currentTarget.value);
          }}
          placeholder={t("skillHistory.summaryPlaceholder")}
          size="sm"
          value={summary}
        />
      ) : (
        <TruncatedText
          className="text-muted-foreground min-w-40 flex-1 text-xs"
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
      {actions.updateToCurrent && !lawChange ? (
        <Button
          loading={updatingBase}
          onClick={onUpdateToCurrent}
          size="xs"
          variant="outline"
        >
          {t("skillHistory.updateToCurrent")}
        </Button>
      ) : null}
      <ProposalWrittenOn writtenOn={proposal.writtenOn} />
      <ProposalTakeOver
        onTakeOver={onTakeOver}
        state={proposal.takeOver}
        takingOver={takingOver}
      />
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
        <DestructiveConfirm
          cancelLabel={t("common.cancel")}
          confirmLabel={t("skillHistory.deleteProposal")}
          description={t("skillHistory.deleteProposalConsequence")}
          describeFailure={(error) =>
            describeUserError(error, t("common.unexpectedError"))
          }
          onConfirm={onDelete}
          title={
            summary === ""
              ? t("skillHistory.deleteProposalTitle")
              : t("common.deleteNamedTitle", { name: summary })
          }
          trigger={
            <Button size="xs" variant="destructive-outline">
              {t("common.delete")}
            </Button>
          }
        />
      ) : null}
      <Button onClick={onBack} size="xs" variant="ghost">
        {t("skillHistory.backToCurrent")}
      </Button>
    </div>
  );
};
