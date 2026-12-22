import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { namedDecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { cn } from "@stll/ui/utils";

import { citationCheckCatalog } from "@/components/docx/citation-check/citation-check-catalog";
import { CITATION_RELATION_DISPLAY } from "@/components/docx/citation-check/citation-check.logic";
import type {
  CitationCheckController,
  CitationCheckResult,
  CitationCheckState,
} from "@/components/docx/citation-check/use-citation-check";
import { CitedDecisionLink } from "@/components/legal-reader/cited-decision-link";
import { decisionTypeKindLabel } from "@/features/case-law/decision-filter-facets.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { formatDecisionDate } from "@/lib/decision-date";

type CitationCheckCardProps = {
  state: CitationCheckState;
  onDismiss: () => void;
  /** Check an answer's sentence against the decision chosen from its list. */
  onChoose: (
    request: Parameters<CitationCheckController["runChosen"]>[0],
  ) => void;
  /** Scroll the editor back to the paragraph the answer is about. */
  onRevealParagraph: (blockId: string) => void;
};

/**
 * What the checks answered, beside the document rather than inside it.
 *
 * A finding is an opinion about the writer's sentence, not an edit to it, so
 * it never touches the text: the writer reads it, opens the decision or the
 * passage it rests on, and dismisses it. The newest answer is shown in full
 * and the ones before it stay as a short stack, because the checks run as the
 * writer moves through the document and an answer scrolled past is still the
 * only record that the citation was read. Docked to the inline start so it
 * clears the review stepper, which owns the bottom centre.
 */
export const CitationCheckCard = ({
  onChoose,
  onDismiss,
  onRevealParagraph,
  state,
}: CitationCheckCardProps) => {
  const tApp = useTranslations();
  const t = citationCheckCatalog.useTranslations();
  const [latest, ...earlier] = state.results;
  if (latest === undefined && state.pending === null) {
    return null;
  }
  const latestBlockId = latest?.blockId ?? null;

  return (
    <aside
      aria-label={t("docxCitationCheck.title")}
      className="bg-popover text-popover-foreground border-border absolute start-6 bottom-24 z-20 flex w-[min(26rem,calc(100vw-3rem))] flex-col gap-2 rounded-lg border p-3 shadow-lg"
    >
      <header className="flex items-start justify-between gap-2">
        <span className="text-muted-foreground text-xs font-medium">
          {t("docxCitationCheck.title")}
        </span>
        <div className="flex items-center gap-1">
          {/* The writer keeps typing while the check runs, so the answer has
              to be able to point back at the paragraph it is about. */}
          {latestBlockId !== null && (
            <Button
              onClick={() => onRevealParagraph(latestBlockId)}
              size="xs"
              variant="ghost"
            >
              {t("docxCitationCheck.goToParagraph")}
            </Button>
          )}
          <Button
            aria-label={tApp("common.close")}
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost"
          >
            <XIcon size={14} />
          </Button>
        </div>
      </header>
      {state.pending !== null && <Checking citation={state.pending.citation} />}
      {latest !== undefined && (
        <CitationCheckBody onChoose={onChoose} result={latest} />
      )}
      {earlier.length > 0 && (
        <div className="border-border flex flex-col gap-1.5 border-t pt-2">
          <span className="text-muted-foreground text-2xs font-medium">
            {t("docxCitationCheck.earlier")}
          </span>
          {earlier.map((result) => (
            <EarlierResult key={result.key} result={result} />
          ))}
        </div>
      )}
    </aside>
  );
};

const CitationCheckBody = ({
  onChoose,
  result,
}: {
  onChoose: CitationCheckCardProps["onChoose"];
  result: CitationCheckResult;
}) => {
  const t = citationCheckCatalog.useTranslations();
  switch (result.status) {
    case "failed":
      return (
        <p className="text-destructive text-sm">
          {t("docxCitationCheck.failed")}
        </p>
      );
    case "not_found": {
      const held = result.heldDecisions;
      return held === undefined || held.length === 0 ? (
        <NotFound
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
            ? t("docxCitationCheck.unavailableNoText")
            : t("docxCitationCheck.unavailableDerivedAi")}
        </p>
      );
    case "checked":
      return <CheckedReading result={result} />;
    default:
      result satisfies never;
      return panic("Unhandled citation-check result");
  }
};

/** One answer from earlier in the session: how it read, and what it read. */
const EarlierResult = ({ result }: { result: CitationCheckResult }) => {
  const t = citationCheckCatalog.useTranslations();
  switch (result.status) {
    case "not_found":
      if (
        result.heldDecisions === undefined ||
        result.heldDecisions.length === 0
      ) {
        return (
          <NotFound
            completeness={result.completeness}
            citation={result.citation}
            className="text-xs"
          />
        );
      }
      // Held as another kind: not an absence, and not decided either.
      return (
        <BidiText as="p" className="text-muted-foreground text-xs">
          {result.citation}
        </BidiText>
      );
    case "failed":
    case "ambiguous":
    case "unavailable":
      // Nothing was decided about this reference, so the row says only that
      // it was read: the reasons are long and belong to the answer in full.
      return (
        <BidiText as="p" className="text-muted-foreground text-xs">
          {result.citation}
        </BidiText>
      );
    case "checked": {
      const display = CITATION_RELATION_DISPLAY[result.relation];

      return (
        <div className="flex flex-wrap items-center gap-2">
          <ReviewStatusBadge tone={display.tone} variant="solid">
            {t(display.label)}
          </ReviewStatusBadge>
          <CitedDecisionLink decision={result.decision}>
            <BidiText as="span" className="text-xs">
              {result.decision.caseNumber}
            </BidiText>
          </CitedDecisionLink>
        </div>
      );
    }
    default:
      result satisfies never;
      return panic("Unhandled citation-check result");
  }
};

type NotFoundResult = Extract<CitationCheckResult, { status: "not_found" }>;

/** Only a lookup that read everything it covers says there is no decision. */
const NotFound = ({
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
        {t("docxCitationCheck.notFullyChecked", { citation })}
      </BidiText>
    );
  }
  return (
    <BidiText as="p" className={cn("text-destructive", className)}>
      {t("docxCitationCheck.notFound", { citation })}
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
  onChoose: (decisionId: string) => void;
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
              {t("docxCitationCheck.checkThisOne")}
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
  onChoose: (decisionId: string) => void;
}) => {
  const t = citationCheckCatalog.useTranslations();

  return (
    <>
      <BidiText as="p" className="text-sm">
        {t("docxCitationCheck.heldAsOtherKind", { citation })}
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
  onChoose: (decisionId: string) => void;
  result: Extract<CitationCheckResult, { status: "ambiguous" }>;
}) => {
  const t = citationCheckCatalog.useTranslations();

  return (
    <>
      <BidiText as="p" className="text-sm">
        {t("docxCitationCheck.ambiguous", { citation: result.citation })}
      </BidiText>
      <DecisionChoices decisions={result.candidates} onChoose={onChoose} />
      {result.candidateSet === "truncated" && (
        <p className="text-muted-foreground text-xs">
          {t("docxCitationCheck.ambiguousTruncated")}
        </p>
      )}
    </>
  );
};

const Checking = ({ citation }: { citation: string }) => {
  const t = citationCheckCatalog.useTranslations();
  const label = t("docxCitationCheck.checking", { citation });

  return (
    <p className="text-muted-foreground flex items-center gap-2 text-sm">
      <Loader label={label} size="sm" />
      <BidiText as="span">{label}</BidiText>
    </p>
  );
};

const CheckedReading = ({
  result,
}: {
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
            {t("docxCitationCheck.probability", {
              probability: result.probability,
            })}
          </span>
        )}
      </div>
      <CitedDecisionLink decision={result.decision}>
        <BidiText as="span">{result.decision.caseNumber}</BidiText>
      </CitedDecisionLink>
      {result.passage === null ? (
        <p className="text-muted-foreground text-xs">
          {t("docxCitationCheck.noPassage")}
        </p>
      ) : (
        <Popover>
          <PopoverTrigger
            render={<Button className="w-fit" size="sm" variant="outline" />}
          >
            {t("docxCitationCheck.showPassage")}
          </PopoverTrigger>
          <PopoverPanel
            align="start"
            className="w-[min(28rem,calc(100vw-2rem))] max-w-none"
            side="top"
          >
            <BidiText as="p" className="text-foreground text-sm">
              {result.passage.text}
            </BidiText>
          </PopoverPanel>
        </Popover>
      )}
    </>
  );
};
