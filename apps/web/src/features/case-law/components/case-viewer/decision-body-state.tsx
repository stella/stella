import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DECISION_TEXT_AVAILABILITY } from "@stll/api-contract/case-law-text-field";
import { missingBodyRetryable } from "@stll/decision-reader/decision-body-state.logic";
import type { MissingBodyReason } from "@stll/decision-reader/decision-body-state.logic";
import { Button } from "@stll/ui/button";

import { DecisionTextAvailabilityMarker } from "@/features/case-law/components/decision-text-availability";
import { publicDecisionReadFilter } from "@/features/case-law/queries/decisions";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";

/**
 * What the reader is told in place of the text, and whether the pane marks the
 * decision as having no text. Total over the reasons, so a new one cannot
 * reach the pane unlabelled. A decision whose record carries no document and
 * one whose publisher offers none read the same to a lawyer; they stay
 * separate reasons because the read reports them separately. A text its
 * source's terms keep back is there, so it is not marked as missing.
 */
const MISSING_BODY_PANE = {
  absent: { message: "caseLaw.viewer.textUnavailable", marksNoText: true },
  pending: { message: "caseLaw.viewer.textPending", marksNoText: false },
  readFailed: { message: "caseLaw.viewer.textReadFailed", marksNoText: false },
  unavailable: { message: "caseLaw.viewer.textUnavailable", marksNoText: true },
  emptyPayload: {
    message: "caseLaw.viewer.textUnavailable",
    marksNoText: true,
  },
  withheld: { message: "caseLaw.viewer.textWithheld", marksNoText: false },
  leftCorpus: { message: "caseLaw.viewer.textLeftCorpus", marksNoText: true },
} as const satisfies Record<
  MissingBodyReason,
  { message: TranslationKey; marksNoText: boolean }
>;

/**
 * The decision's text did not resolve, and the pane says which of the reasons
 * it was rather than standing empty. A reason the reader can do something
 * about carries the retry; one that will never change does not.
 */
export const MissingDecisionBody = ({
  busy = false,
  onRetry,
  reason,
}: {
  busy?: boolean | undefined;
  onRetry: () => void;
  reason: MissingBodyReason;
}) => {
  const t = useTranslations();
  const pane = MISSING_BODY_PANE[reason];

  return (
    <div className="reader-chrome flex flex-col items-center gap-3 py-16">
      {pane.marksNoText && (
        <DecisionTextAvailabilityMarker
          availability={DECISION_TEXT_AVAILABILITY.METADATA_ONLY}
        />
      )}
      <p className="text-muted-foreground text-sm text-balance">
        {t(pane.message)}
      </p>
      {missingBodyRetryable(reason) && (
        <Button loading={busy} onClick={onRetry} size="sm" variant="outline">
          {t("common.retry")}
        </Button>
      )}
    </div>
  );
};

/**
 * The same pane, wired to the reads behind it.
 *
 * The retry refetches every cached read holding this decision rather than one
 * chosen key: the page reaches a decision by slug and the inspector by id, so
 * a retry that asked only for the id would leave the read the page is showing
 * untouched. The reason stays the one derived from the copy on screen — a
 * fresher read reporting a body does not mean the body beside this pane
 * arrived, and reporting that a decision simply has no text would be a
 * terminal answer this pane has no grounds to give.
 */
export const DecisionBodyUnavailable = ({
  decisionId,
  reason,
}: {
  decisionId: string;
  reason: MissingBodyReason;
}) => {
  const queryClient = useQueryClient();
  const filter = publicDecisionReadFilter(decisionId);

  return (
    <MissingDecisionBody
      busy={useIsFetching(filter) > 0}
      onRetry={() => {
        detached(
          queryClient.refetchQueries(filter),
          "case-law.decision-text-retry",
        );
      }}
      reason={reason}
    />
  );
};
