import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { READ_ONLY_REASON_MESSAGE_KEY } from "@stll/folio-core/managers/EditorModeManager";
import type { EditorReadOnlyReason } from "@stll/folio-core/managers/EditorModeManager";
import type { EditorMode } from "@stll/folio-react";
import { useKeyedState } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

export const useDocxReviewViewGuidance = () => {
  const t = useTranslations("folio");
  return () => {
    stellaToast.info(t(READ_ONLY_REASON_MESSAGE_KEY["review-display-mode"]));
  };
};

/**
 * The editing mode the reader picked in Folio. Folio's own "viewing" mode is
 * not kept: a locked document renders as viewing regardless, and locking it
 * returns the mode to editing for the next unlock (the pick is held per lock
 * state, so it starts over whenever the lock changes).
 */
export const useDocxEditorMode = (
  isUnlocked: boolean,
  requestUnlock: () => void,
) => {
  const showReviewViewGuidance = useDocxReviewViewGuidance();
  const [editorMode, setEditorMode] = useKeyedState<EditorMode>(
    isUnlocked,
    "editing",
  );

  const handleEditorModeChange = (mode: EditorMode) => {
    if (mode !== "viewing") {
      setEditorMode(mode);
    }
  };

  const handleReadonlyEditAttempt = (reason: EditorReadOnlyReason) => {
    // Unlocking cannot make a projected review view editable.
    switch (reason) {
      case "review-display-mode":
        showReviewViewGuidance();
        return;
      case "host-read-only":
      case "viewing-mode":
        requestUnlock();
        return;
      default:
        reason satisfies never;
        panic("Unknown document edit refusal");
    }
  };

  return { editorMode, handleEditorModeChange, handleReadonlyEditAttempt };
};
