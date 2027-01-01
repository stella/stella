import { useBrowserEditEvents } from "@/lib/files/use-browser-edit-events";

import type { EditSession } from "./use-edit-session";
import { useEndedSession } from "./use-ended-session";

/** Follows what others and the server say about the open session. */
export const useDocxSessionEvents = (
  editSession: Pick<EditSession, "releaseEnded" | "state">,
  finish: () => Promise<boolean>,
) => {
  useEndedSession(editSession, finish);
  const { state } = editSession;
  useBrowserEditEvents(
    state.status === "editing"
      ? {
          sessionId: state.draft.sessionId,
          sessionToken: state.sessionToken,
          fileName: state.fileName,
        }
      : null,
    finish,
  );
};
