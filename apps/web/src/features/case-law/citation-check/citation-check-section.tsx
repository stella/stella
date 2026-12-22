import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { FileSearchIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { citationCheckCatalog } from "@/features/case-law/citation-check/citation-check-catalog";
import {
  CheckingCitation,
  CitationCheckFinding,
} from "@/features/case-law/citation-check/citation-check-finding";
import type { CitationCheckController } from "@/features/case-law/citation-check/use-citation-check";
import { detached } from "@/lib/detached";

/**
 * The check on a citation's own card: the sentence it would judge, the button
 * that asks for it, and what it answered.
 */
export const CitationCheckSection = ({
  citationCheck: { runChosen, state },
  onCheck,
  sentence,
}: {
  citationCheck: CitationCheckController;
  onCheck: () => void;
  sentence: string;
}) => {
  const tApp = useTranslations();
  const t = citationCheckCatalog.useTranslations();
  const result = state.results.at(0);

  return (
    <section
      aria-label={t("citationCheck.title")}
      className="border-border flex flex-col gap-2 border-t pt-2"
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-muted-foreground text-xs">
          {t("citationCheck.checkedSentence")}
        </span>
        <TruncatedText
          className="text-sm"
          lines={3}
          render={<BidiText as="p" />}
        >
          {sentence}
        </TruncatedText>
      </div>
      <div aria-live="polite" className="flex flex-col gap-2">
        {state.pending !== null && (
          <CheckingCitation citation={state.pending.citation} />
        )}
        {state.pending === null && result !== undefined && (
          <CitationCheckFinding
            onChoose={(request) =>
              detached(runChosen(request), "citation-check.choose")
            }
            place="card"
            result={result}
          />
        )}
      </div>
      {state.pending === null &&
        (result === undefined || result.status === "failed") && (
          <Button
            className="w-fit"
            onClick={onCheck}
            size="sm"
            variant="outline"
          >
            <FileSearchIcon aria-hidden="true" className="size-3.5" />
            {result === undefined
              ? t("citationCheck.action")
              : tApp("common.retry")}
          </Button>
        )}
    </section>
  );
};
