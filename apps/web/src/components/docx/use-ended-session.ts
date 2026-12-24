import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { detached } from "@/lib/detached";

import { takeSessionEnded, useDocxDraftStore } from "./docx-draft-suggestions";
import type { EditSession } from "./use-edit-session";
import { activeEditSessionId } from "./use-edit-session.logic";

/**
 * Accepting a suggestion can be the first thing to learn that the session is
 * over. The editor then stops offering edits no one can take. `leave` saves and
 * closes, or offers the document as a download when it cannot.
 */
export const useEndedSession = (
  { releaseEnded, state }: Pick<EditSession, "releaseEnded" | "state">,
  leave: () => Promise<boolean>,
) => {
  const sessionId = activeEditSessionId(state);
  const reports = useDocxDraftStore(({ drafts }) =>
    sessionId === null ? 0 : (drafts[sessionId]?.endedReports ?? 0),
  );
  const settle = useLatestCallback(async (owner: string) => {
    if (!(await releaseEnded(owner))) {
      await leave();
    }
  });
  useExternalSyncEffect(() => {
    // Taken once: a session that stays open is asked about again only when
    // another acceptance is refused.
    if (sessionId !== null && reports > 0 && takeSessionEnded(sessionId)) {
      detached(settle(sessionId), "docx.settle-ended-session");
    }
  }, [reports, sessionId, settle]);
};
