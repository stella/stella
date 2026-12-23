/**
 * The citation check on the card of a link in an answer, loaded only where
 * the check is on. The check runs when the reader asks for it and never by
 * itself: each one is a decision-model request the organization pays for.
 */

import { toSafeId } from "@stll/api-contract/safe-id";

import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import { citationCheckCatalog } from "@/features/case-law/citation-check/citation-check-catalog";
import { CitationCheckSection } from "@/features/case-law/citation-check/citation-check-section";
import { linkedCitationCheckKey } from "@/features/case-law/citation-check/citation-check.logic";
import {
  createCitationCheckSession,
  useCitationCheckSession,
} from "@/features/case-law/citation-check/use-citation-check";
import type { CitationCheckSession } from "@/features/case-law/citation-check/use-citation-check";
import { detached } from "@/lib/detached";
import type { SafeId } from "@/lib/safe-id";

/** Each citation's checks, made when it is first offered one. */
const sessions = new WeakMap<object, CitationCheckSession>();

const sessionOf = (checks: object): CitationCheckSession => {
  const held = sessions.get(checks);
  if (held !== undefined) {
    return held;
  }
  const session = createCitationCheckSession();
  sessions.set(checks, session);
  return session;
};

type LinkedCitationCheckProps = {
  /**
   * The citation's own token. The card unmounts as it closes, and the offer
   * ends with every new turn; its checks last as long as the token.
   */
  checks: object;
  decision: DecisionCitationMetadata;
  /** The answer's sentence the decision is cited for. */
  sentence: string;
  /** The chat the answer belongs to. */
  threadId: SafeId<"chatThread">;
};

export const LinkedCitationCheck = ({
  checks,
  decision,
  sentence,
  threadId,
}: LinkedCitationCheckProps) => {
  const citationCheck = useCitationCheckSession(sessionOf(checks));
  const { pending, results } = citationCheck.state;
  const decisionId = toSafeId<"caseLawDecision">(decision.decisionId);
  // A finding is about this sentence and decision, never another: reading the
  // chat again can change what the answer says.
  const key = linkedCitationCheckKey({ claim: sentence, decisionId });
  const shown = {
    ...citationCheck,
    state: {
      pending: pending?.key === key ? pending : null,
      results: results.filter((result) => result.key === key),
    },
  };

  return (
    <citationCheckCatalog.Provider fallback={null}>
      <CitationCheckSection
        citationCheck={shown}
        onCheck={() =>
          detached(
            citationCheck.runLinked({
              citation: decision.caseNumber,
              claim: sentence,
              decisionId,
              threadId,
            }),
            "chat.citation-check",
          )
        }
        sentence={sentence}
      />
    </citationCheckCatalog.Provider>
  );
};
