import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { detached } from "@/lib/detached";

import { takeSessionEnded, useDocxDraftStore } from "./docx-draft-suggestions";
import type { DocxDraft } from "./docx-draft-suggestions";
import type { EditSession } from "./use-edit-session";
import { activeDraft } from "./use-edit-session.logic";

/**
 * Accepting a suggestion can be the first thing to learn that the session is
 * over. The editor then stops offering edits no one can take. `leave` saves and
 * closes, or offers the document as a download when it cannot.
 */
export const useEndedSession = (
  { releaseEnded, state }: Pick<EditSession, "releaseEnded" | "state">,
  leave: () => Promise<boolean>,
) => {
  const draft = activeDraft(state);
  const reports = useDocxDraftStore(({ drafts }) =>
    draft === null ? 0 : (drafts.get(draft)?.endedReports ?? 0),
  );
  const settle = useLatestCallback(async (owner: DocxDraft) => {
    if (!(await releaseEnded(owner))) {
      await leave();
    }
  });
  useExternalSyncEffect(() => {
    // Taken once: a session that stays open is asked about again only when
    // another acceptance is refused.
    if (draft !== null && reports > 0 && takeSessionEnded(draft)) {
      detached(settle(draft), "docx.settle-ended-session");
    }
  }, [draft, reports, settle]);
};
