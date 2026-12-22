import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { namedDecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import {
  checkedDocumentOf,
  CITATION_CHECK_CLAIM_MAX_CHARS,
} from "@stll/api-contract/citation-check";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { cn } from "@stll/ui/utils";

import { CitedDecisionLink } from "@/components/legal-reader/cited-decision-link";
import { citationCheckCatalog } from "@/features/case-law/citation-check/citation-check-catalog";
import type { CitationCheckRefusal } from "@/features/case-law/citation-check/citation-check-refusal";
import { CITATION_RELATION_DISPLAY } from "@/features/case-law/citation-check/citation-check.logic";
import { UsageLimitNotice } from "@/features/case-law/citation-check/usage-limit-notice";
import type {
  CitationCheckController,
  CitationCheckResult,
} from "@/features/case-law/citation-check/use-citation-check";
import { decisionTypeKindLabel } from "@/features/case-law/decision-filter-facets.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { formatDecisionDate } from "@/lib/decision-date";

/**
 * Where a finding is shown. A `standalone` one names the decision it read and
 * keeps the passage behind a button; one on the citation's own `card` sits
 * under the decision's name already, so it only shows the passage.
 */
type CitationCheckFindingPlace = "standalone" | "card";

type CitationCheckFindingProps = {
  result: CitationCheckResult;
  place: CitationCheckFindingPlace;
  /** Check an answer's sentence against the decision chosen from its list. */
  onChoose: (
    request: Parameters<CitationCheckController["runChosen"]>[0],
  ) => void;
  /** Ask again what a check that did not complete asked. */
  onRetry: (result: Parameters<CitationCheckController["runAgain"]>[0]) => void;
};

const REFUSAL_LABEL = {
  chat_anonymized: "citationCheck.refusedChatAnonymized",
  chat_not_found: "citationCheck.refusedChatNotFound",
  not_available: "citationCheck.refusedNotAvailable",
  not_checked: "citationCheck.refusedNotChecked",
} as const satisfies Record<
  Exclude<CitationCheckRefusal["reason"], "usage_limit" | "selection_too_long">,
  string
>;

/** What one check answered, the same on every surface that runs one. */
export const CitationCheckFinding = ({
  onChoose,
  onRetry,
  place,
  result,
}: CitationCheckFindingProps) => {
  const tApp = useTranslations();
  const t = citationCheckCatalog.useTranslations();
  switch (result.status) {
    case "failed":
      return (
        <>
          <p className="text-destructive text-sm">
            {t("citationCheck.failed")}
          </p>
          <Button
            className="w-fit"
            onClick={() => onRetry(result)}
            size="sm"
            variant="outline"
          >
            {tApp("common.retry")}
          </Button>
        </>
      );
    case "refused":
      return <CheckRefused refusal={result.refusal} />;
    case "not_found": {
      const held = result.heldDecisions;
      return held === undefined || held.length === 0 ? (
        <CitationNotFound
          completeness={result.completeness}
          citation={result.citation}
        />
      ) : (
        <HeldAsOtherKind
          citation={result.citation}
          held={held}
          onChoose={(decisionId) => onChoose({ result, decisionId })}
        />
      );
    }
    case "ambiguous":
      return (
        <Candidates
          onChoose={(decisionId) => onChoose({ result, decisionId })}
          result={result}
        />
      );
    case "unavailable":
      return (
        <p className="text-muted-foreground text-sm">
          {result.reason === "no_text"
            ? t("citationCheck.unavailableNoText")
            : t("citationCheck.unavailableDerivedAi")}
        </p>
      );
    case "checked":
      return <CheckedReading place={place} result={result} />;
    default:
      result satisfies never;
      return panic("Unhandled citation-check result");
  }
};

const CheckRefused = ({ refusal }: { refusal: CitationCheckRefusal }) => {
  const t = citationCheckCatalog.useTranslations();
  if (refusal.reason === "usage_limit") {
    return <UsageLimitNotice reason={refusal.limit} />;
  }
  return (
    <p className="text-muted-foreground text-sm">
      {refusal.reason === "selection_too_long"
        ? t("citationCheck.refusedSelectionTooLong", {
            limit: CITATION_CHECK_CLAIM_MAX_CHARS,
          })
        : t(REFUSAL_LABEL[refusal.reason])}
    </p>
  );
};

type NotFoundResult = Extract<CitationCheckResult, { status: "not_found" }>;

/** Only a lookup that read everything it covers says there is no decision. */
export const CitationNotFound = ({
  citation,
  className = "text-sm",
  completeness,
}: {
  citation: string;
  className?: string;
  completeness: NotFoundResult["completeness"];
}) => {
  const t = citationCheckCatalog.useTranslations();

  if (completeness !== "complete") {
    return (
      <BidiText as="p" className={cn("text-muted-foreground", className)}>
        {t("citationCheck.notFullyChecked", { citation })}
      </BidiText>
    );
  }
  return (
    <BidiText as="p" className={cn("text-destructive", className)}>
      {t("citationCheck.notFound", { citation })}
    </BidiText>
  );
};

type ListedDecision = Extract<
  CitationCheckResult,
  { status: "ambiguous" }
>["candidates"][number];

/**
 * The decisions an answer lists, each with what tells it from the others
 * (court, kind, date) and a way to check the sentence against it.
 */
const DecisionChoices = ({
  decisions,
  onChoose,
}: {
  decisions: readonly ListedDecision[];
  onChoose: (decisionId: ListedDecision["id"]) => void;
}) => {
  const tApp = useTranslations();
  const t = citationCheckCatalog.useTranslations();
  const format = useFormatter();

  return (
    <ul className="flex flex-col gap-1.5">
      {decisions.map((decision) => {
        const kind = namedDecisionTypeKind(decision.decisionTypeKind);
        const details = [
          decision.court,
          kind === null ? null : decisionTypeKindLabel(kind, tApp),
          formatDecisionDate(decision.decisionDate, format),
        ].filter((detail): detail is string => detail !== null);
        return (
          <li
            key={decision.id}
            className="flex flex-wrap items-center gap-x-2 text-xs"
          >
            <CitedDecisionLink decision={decision}>
              <BidiText as="span">{decision.caseNumber}</BidiText>
            </CitedDecisionLink>
            <BidiText as="span" className="text-muted-foreground">
              {details.join(" · ")}
            </BidiText>
            <Button
              className="ms-auto"
              onClick={() => onChoose(decision.id)}
              size="xs"
              variant="outline"
            >
              {t("citationCheck.checkThisOne")}
            </Button>
          </li>
        );
      })}
    </ul>
  );
};

/**
 * A number held only as another kind than the one cited (an Advocate
 * General's opinion under a bare number): said as such, never checked in the
 * writer's place.
 */
const HeldAsOtherKind = ({
  citation,
  held,
  onChoose,
}: {
  citation: string;
  held: readonly ListedDecision[];
  onChoose: (decisionId: ListedDecision["id"]) => void;
}) => {
  const t = citationCheckCatalog.useTranslations();

  return (
    <>
      <BidiText as="p" className="text-sm">
        {t("citationCheck.heldAsOtherKind", { citation })}
      </BidiText>
      <DecisionChoices decisions={held} onChoose={onChoose} />
    </>
  );
};

/**
 * A reference that names more than one decision: each is listed for the
 * reader to choose, and none is checked in their place.
 */
const Candidates = ({
  onChoose,
  result,
}: {
  onChoose: (decisionId: ListedDecision["id"]) => void;
  result: Extract<CitationCheckResult, { status: "ambiguous" }>;
}) => {
  const t = citationCheckCatalog.useTranslations();

  return (
    <>
      <BidiText as="p" className="text-sm">
        {t("citationCheck.ambiguous", { citation: result.citation })}
      </BidiText>
      <DecisionChoices decisions={result.candidates} onChoose={onChoose} />
      {result.candidateSet === "truncated" && (
        <p className="text-muted-foreground text-xs">
          {t("citationCheck.ambiguousTruncated")}
        </p>
      )}
    </>
  );
};

export const CheckingCitation = ({ citation }: { citation: string }) => {
  const t = citationCheckCatalog.useTranslations();
  const label = t("citationCheck.checking", { citation });

  return (
    <p className="text-muted-foreground flex items-center gap-2 text-sm">
      <Loader label={label} size="sm" />
      <BidiText as="span">{label}</BidiText>
    </p>
  );
};

const CheckedReading = ({
  place,
  result,
}: {
  place: CitationCheckFindingPlace;
  result: Extract<CitationCheckResult, { status: "checked" }>;
}) => {
  const t = citationCheckCatalog.useTranslations();
  const display = CITATION_RELATION_DISPLAY[result.relation];

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <ReviewStatusBadge size="sm" tone={display.tone} variant="solid">
          {t(display.label)}
        </ReviewStatusBadge>
        {/* An uncertain reading carries no probability to show. */}
        {result.probability !== null && (
          <span className="text-muted-foreground text-xs">
            {/* A percent placeholder, not a pre-multiplied number: the locale
                decides the sign's position and whether a space precedes it. */}
            {t("citationCheck.probability", {
              probability: result.probability,
            })}
          </span>
        )}
      </div>
      <p className="text-muted-foreground text-xs">
        {t(display.hint, {
          document: checkedDocumentOf(result.decision.decisionTypeKind),
        })}
      </p>
      {place === "standalone" && (
        <CitedDecisionLink decision={result.decision}>
          <BidiText as="span">{result.decision.caseNumber}</BidiText>
        </CitedDecisionLink>
      )}
      {result.passage === null ? (
        <p className="text-muted-foreground text-xs">
          {t("citationCheck.noPassage")}
        </p>
      ) : (
        <CheckedPassage place={place} text={result.passage.text} />
      )}
    </>
  );
};

/** The document's own words the reading rests on. */
const CheckedPassage = ({
  place,
  text,
}: {
  place: CitationCheckFindingPlace;
  text: string;
}): ReactNode => {
  const t = citationCheckCatalog.useTranslations();
  const passage = (
    <BidiText as="p" className="text-foreground text-sm">
      {text}
    </BidiText>
  );
  switch (place) {
    case "card":
      return passage;
    case "standalone":
      return (
        <Popover>
          <PopoverTrigger
            render={<Button className="w-fit" size="sm" variant="outline" />}
          >
            {t("citationCheck.showPassage")}
          </PopoverTrigger>
          <PopoverPanel
            align="start"
            className="w-[min(28rem,calc(100vw-2rem))] max-w-none"
            side="top"
          >
            {passage}
          </PopoverPanel>
        </Popover>
      );
    default:
      place satisfies never;
      return panic("Unhandled citation-check finding place");
  }
};
