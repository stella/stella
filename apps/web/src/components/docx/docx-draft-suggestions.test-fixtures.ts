import { panic } from "better-result";

import {
  createDraftHistoryFollower,
  openDocxDraft,
} from "./docx-draft-suggestions";
import type { AcceptedSuggestion } from "./docx-draft-suggestions";

type OpenTestDraftOptions = { entityId: string; sessionId?: string };

/** A new draft, and an editor of it that takes in what the list accepts. */
export const openTestDraft = ({
  entityId,
  sessionId = "019a0000-0000-7000-8000-000000000008",
}: OpenTestDraftOptions) => {
  const { draft } = openDocxDraft({ sessionId, entityId, held: [] });
  const history = createDraftHistoryFollower(() => draft);
  return {
    draft,
    /** One change that puts the text of these suggestions in. */
    apply: (...suggestions: AcceptedSuggestion[]) => {
      history.onCanonicalHistory("opened");
      return (
        history.noteApply(suggestions, "inserted") ??
        panic("The draft is not open")
      );
    },
  };
};

/** A suggestion the server has a row for, accepted as a direct change. */
export const acceptedDirectly = (id: string): AcceptedSuggestion => ({
  id,
  persisted: true,
  appliedMode: "direct",
});
