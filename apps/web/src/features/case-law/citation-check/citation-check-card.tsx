import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { SwitchField } from "@stll/ui/switch";

import { CitedDecisionLink } from "@/components/legal-reader/cited-decision-link";
import { citationCheckCatalog } from "@/features/case-law/citation-check/citation-check-catalog";
import {
  CheckingCitation,
  CitationCheckFinding,
  CitationNotFound,
} from "@/features/case-law/citation-check/citation-check-finding";
import { CITATION_RELATION_DISPLAY } from "@/features/case-law/citation-check/citation-check.logic";
import type { CheckCitationsWhileWriting } from "@/features/case-law/citation-check/use-check-citations-while-writing";
import type {
  CitationCheckController,
  CitationCheckResult,
  CitationCheckState,
} from "@/features/case-law/citation-check/use-citation-check";

type CitationCheckCardProps = {
  state: CitationCheckState;
  onDismiss: () => void;
  /** Check an answer's sentence against the decision chosen from its list. */
  onChoose: (
    request: Parameters<CitationCheckController["runChosen"]>[0],
  ) => void;
  /** Ask again what a check that did not complete asked. */
  onRetry: (result: Parameters<CitationCheckController["runAgain"]>[0]) => void;
  /** Scroll the editor back to the paragraph the answer is about. */
  onRevealParagraph: (blockId: string) => void;
  /** The writer's own switch, offered beside an answer nobody asked for. */
  whileWriting: CheckCitationsWhileWriting;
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
  onRetry,
  onRevealParagraph,
  state,
  whileWriting,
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
      aria-label={t("citationCheck.title")}
      className="soft-surface soft-solid text-popover-foreground absolute start-6 bottom-24 z-20 flex w-[min(26rem,calc(100vw-3rem))] flex-col gap-2 rounded-lg p-3 [--soft-surface-fill:var(--popover)]"
    >
      <header className="flex items-start justify-between gap-2">
        <span className="text-muted-foreground text-xs font-medium">
          {t("citationCheck.title")}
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
              {t("citationCheck.goToParagraph")}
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
      {state.pending !== null && (
        <CheckingCitation citation={state.pending.citation} />
      )}
      {latest !== undefined && (
        <CitationCheckFinding
          onChoose={onChoose}
          onRetry={onRetry}
          place="standalone"
          result={latest}
        />
      )}
      {latest?.origin === "automatic" && (
        <div className="border-border border-t">
          <SwitchField
            checked={whileWriting.checked}
            disabled={whileWriting.isSaving}
            disabledReason={tApp("common.saving")}
            label={tApp("settings.account.checkCitationsWhileWriting")}
            onCheckedChange={whileWriting.save}
            size="sm"
          />
        </div>
      )}
      {earlier.length > 0 && (
        <div className="border-border flex flex-col gap-1.5 border-t pt-2">
          <span className="text-muted-foreground text-2xs font-medium">
            {t("citationCheck.earlier")}
          </span>
          {earlier.map((result) => (
            <EarlierResult key={result.key} result={result} />
          ))}
        </div>
      )}
    </aside>
  );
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
          <CitationNotFound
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
    case "refused":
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
