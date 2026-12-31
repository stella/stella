import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { Heading } from "@stll/ui/heading";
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
  proposalGroups,
  SkillProposalDecision,
  SkillProposalDetail,
  SkillProposalStatus,
  SkillProposalSummary,
} from "./skill-history.logic";
import {
  isOpenProposalStatus,
  PROPOSAL_STATUS_LABEL_KEY,
  proposalBarActions,
} from "./skill-history.logic";

type ProposalListProps = {
  groups: ReturnType<typeof proposalGroups>;
  openProposalId: string | null;
  authorName: MemberNameLookup;
  onOpenProposal: (proposalId: string) => void;
};

export const ProposalList = ({
  groups,
  openProposalId,
  authorName,
  onOpenProposal,
}: ProposalListProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [expanded, setExpanded] = useState(false);
  const rows = (items: readonly SkillProposalSummary[], action: string) => (
    <ul className="divide-y">
      {items.map((proposal) => {
        const { id, createdAt, authorId, summary, status, publishAt } =
          proposal;
        const meta = t("skillHistory.proposalMeta", {
          author: authorName(authorId),
          date: format.dateTime(new Date(createdAt), {
            day: "numeric",
            month: "short",
            hour: "numeric",
            minute: "2-digit",
          }),
        });
        const detail = () => {
          if (status === "scheduled" && publishAt !== null) {
            return t("skillHistory.appearsOn", {
              date: formatValidityDate(publishAt, format) ?? publishAt,
            });
          }
          if (status === "accepted" || status === "rejected") {
            return t(PROPOSAL_STATUS_LABEL_KEY[status]);
          }
          if (!proposal.baseIsCurrent || status === "stale") {
            return t("skillHistory.changedMeanwhile");
          }
          if (status === "proposed" && items === groups.sent) {
            return t("skillHistory.awaitingReview");
          }
          return null;
        };
        return (
          <li key={id}>
            <Button
              aria-current={id === openProposalId ? "true" : undefined}
              className="h-auto w-full justify-between"
              onClick={() => onOpenProposal(id)}
              selected={id === openProposalId}
              size="row"
              variant="ghost"
            >
              <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start">
                <TruncatedText className="max-w-full">
                  {summary.trim().split(/(?<=[.!?؟])\s+/u, 1)[0] ||
                    t("skillHistory.instructionChange")}
                </TruncatedText>
                <TruncatedText className="text-muted-foreground max-w-full text-xs font-normal">
                  {meta}
                </TruncatedText>
                <span className="text-muted-foreground text-xs font-normal whitespace-normal empty:hidden">
                  {detail()}
                </span>
              </span>
              <span className="text-primary shrink-0 text-xs">{action}</span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
  const section = (
    items: readonly SkillProposalSummary[],
    title: string,
    action: string,
  ) =>
    items.length > 0 && (
      <section>
        <Heading className="mx-3 mt-3" level={3} tone="muted" variant="note">
          {title}
        </Heading>
        {rows(items, action)}
      </section>
    );
  const open = t("common.open");
  return (
    <>
      {section(
        groups.waiting,
        t("skillHistory.waitingForYou"),
        t("skillHistory.reviewProposal"),
      )}
      {section(
        groups.mine,
        t("skillHistory.inProgress"),
        t("skillHistory.resumeProposal"),
      )}
      {section(groups.sent, t("skillHistory.sentProposals"), open)}
      {section(groups.scheduled, t("skillHistory.statusScheduled"), open)}
      {Array.from(groups.others, ([id, items]) => (
        <div key={id ?? "former"}>{section(items, authorName(id), open)}</div>
      ))}
      {groups.finished.length > 0 && (
        <>
          <Button
            size="row"
            variant="ghost"
            className="w-full justify-start"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <DisclosureChevron open={expanded} />
            {t("skillHistory.finishedProposals")}
          </Button>
          {expanded && rows(groups.finished, open)}
        </>
      )}
    </>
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
  canAccept: boolean;
  onTakeOver: () => void;
  state: SkillProposalDetail["takeOver"];
  takingOver: boolean;
};

/** Puts the proposed text into the draft, or says why it cannot go there. */
const ProposalTakeOver = ({
  canAccept,
  onTakeOver,
  state,
  takingOver,
}: ProposalTakeOverProps) => {
  const t = useTranslations();
  switch (state) {
    case "available":
      return (
        <Button
          variant={canAccept ? "outline" : "default"}
          loading={takingOver}
          onClick={onTakeOver}
          size="xs"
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
  canSend: boolean;
  onChangeStatus: (status: "draft" | "proposed") => void;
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
  canSend,
  onChangeStatus,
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
  const scheduleDate =
    canSchedule && actions.accept
      ? formatValidityDate(publishAt, format)
      : null;
  const applyingReason = t("docxReview.applyingReviewDecision");
  const immediateLabel = lawChange
    ? t("skillHistory.publishNow")
    : t("common.accept");

  const takeOver = (
    <ProposalTakeOver
      canAccept={actions.accept}
      onTakeOver={onTakeOver}
      state={proposal.takeOver}
      takingOver={takingOver}
    />
  );
  const sendAction = canSend && isAuthor && status === "draft" && (
    <Button
      key="send"
      variant={proposal.takeOver === "available" ? "ghost" : "default"}
      size="xs"
      onClick={() => onChangeStatus("proposed")}
    >
      {t("skillHistory.submitForReview")}
    </Button>
  );
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-b px-3 py-2">
      <ProposalStatusBadge proposal={proposal} />
      {!baseIsCurrent && isOpen && (
        <span className="text-warning-foreground text-xs">
          {t("skillHistory.changedMeanwhile")}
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
          {summary === "" ? t("skillHistory.instructionChange") : summary}
        </TruncatedText>
      )}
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
      <DecisionBar
        cancel={
          <Button onClick={onBack} size="xs" variant="ghost">
            {t("skillHistory.backToCurrent")}
          </Button>
        }
        destructive={
          isAuthor && isOpen ? (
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
                  : t("common.deleteNamedTitle", {
                      name: summary.trimEnd().replace(/\.$/u, ""),
                    })
              }
              trigger={
                <Button size="xs" variant="ghost">
                  {t("common.delete")}
                </Button>
              }
            />
          ) : null
        }
        others={[
          isAuthor && status === "proposed" && (
            <Button
              key="withdraw"
              variant="outline"
              size="xs"
              onClick={() => onChangeStatus("draft")}
            >
              {t("skillHistory.withdrawProposal")}
            </Button>
          ),
          proposal.takeOver === "available" && sendAction,
        ]}
        main={proposal.takeOver === "available" ? takeOver : sendAction}
      />
      {proposal.takeOver !== "available" && takeOver}
    </div>
  );
};
