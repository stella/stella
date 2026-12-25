import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { CheckIcon } from "@stll/ui/icons";

import { ACCEPTED_IN_DRAFT_KEYS } from "./review-bar.logic";
import { acceptedInDraftOf } from "./review-store";
import type { ReviewSuggestionAcceptance } from "./review-store";
import type { ReviewActions } from "./use-review-actions";

type AcceptedSuggestionProps = {
  suggestion: ReviewSuggestionAcceptance;
  continueDraft: ReviewActions["continueDraft"];
};

/** An accepted suggestion on its card, with the way back into the reader's own
 *  unfinished draft. */
export const AcceptedSuggestion = ({
  suggestion,
  continueDraft,
}: AcceptedSuggestionProps) => {
  const t = useTranslations();
  const holder = acceptedInDraftOf(suggestion);
  return (
    <>
      <span className="text-muted-foreground flex items-center gap-1 text-xs">
        <CheckIcon className="size-3 shrink-0" />
        {t(
          holder === null
            ? "inspector.review.decisions.accepted"
            : ACCEPTED_IN_DRAFT_KEYS[holder],
        )}
      </span>
      {suggestion.resumedFromDraft === true && continueDraft !== null && (
        <Button onClick={continueDraft} size="sm" variant="outline">
          {t("inspector.review.continueDraft")}
        </Button>
      )}
    </>
  );
};
