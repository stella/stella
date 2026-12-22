/**
 * An answer's citation with the citation check on its card, loaded only where
 * the check is on. The check runs when the reader asks for it and never by
 * itself: each one is a decision-model request the organization pays for.
 */

import type { ComponentProps } from "react";

import { toSafeId } from "@stll/api-contract/safe-id";

import { InlineDecisionCitation } from "@/components/references/inline-decision-citation";
import { citationCheckCatalog } from "@/features/case-law/citation-check/citation-check-catalog";
import { CitationCheckSection } from "@/features/case-law/citation-check/citation-check-section";
import { useCitationCheck } from "@/features/case-law/citation-check/use-citation-check";
import { detached } from "@/lib/detached";
import type { SafeId } from "@/lib/safe-id";

type CheckedInlineCitationProps = Omit<
  ComponentProps<typeof InlineDecisionCitation>,
  "check"
> & {
  /** The answer's sentence the decision is cited for. */
  sentence: string;
  /** The chat the answer belongs to. */
  threadId: SafeId<"chatThread">;
};

export const CheckedInlineCitation = ({
  sentence,
  threadId,
  ...citation
}: CheckedInlineCitationProps) => {
  // Held here, above the card: the card unmounts when it closes, and an
  // answer already paid for has to be there when it opens again.
  const citationCheck = useCitationCheck();
  const { caseNumber, decisionId } = citation.decision;

  return (
    <InlineDecisionCitation
      {...citation}
      check={
        <citationCheckCatalog.Provider fallback={null}>
          <CitationCheckSection
            citationCheck={citationCheck}
            onCheck={() =>
              detached(
                citationCheck.runLinked({
                  citation: caseNumber,
                  claim: sentence,
                  decisionId: toSafeId<"caseLawDecision">(decisionId),
                  threadId,
                }),
                "chat.citation-check",
              )
            }
            sentence={sentence}
          />
        </citationCheckCatalog.Provider>
      }
    />
  );
};
