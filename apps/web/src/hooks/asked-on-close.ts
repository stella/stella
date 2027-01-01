import type { QueryClient } from "@tanstack/react-query";

import { isOpenWorkLeft, leavePhase } from "@/hooks/open-work";
import { isDocumentEnding, readPageMember } from "@/lib/account/page-document";
import { pageStaysFor } from "@/lib/account/page-stays";
import { readsNobodySignedIn } from "@/lib/account/user-scoped-storage";

// Which unsaved work the browser asks about. It loads with the app, so nothing
// here may import an editor's guard (`use-unsaved-work.ts`).

export type UnsavedWorkSurface =
  | "ai-provider-settings"
  | "chat-draft"
  | "chat-message-edit"
  | "contact-field"
  | "contact-notes"
  | "contact-person-details"
  | "docx-edit-session"
  | "document-docx-editor"
  | "file-upload"
  | "import-report"
  | "knowledge-field"
  | "inspector-tab"
  | "pdf-content-editor"
  | "pdf-page-organizer"
  | "playbook-editor"
  | "saved-field"
  | "skill-editor"
  | "template-studio"
  | "waiting-change";

/** Only the browser warns about a running upload: it is no unsaved change,
 *  which is what the question before a session change speaks of. */
export const isAskedBeforeSessionChange = (
  surface: UnsavedWorkSurface,
): boolean => surface !== "file-upload";

/** An upload goes on until the server has changed the session; after that it
 *  has nothing left to be saved to, like everything else on the page. */
export const isLeftWithSession = (surface: UnsavedWorkSurface): boolean =>
  leavePhase() === "page-ends" ||
  (isAskedBeforeSessionChange(surface) && isOpenWorkLeft()) ||
  (isHeldByNoEditor(surface) && isMemberGone());

/** An unsent chat, or a change that waits to be sent: no editor is open for
 *  it. */
const isHeldByNoEditor = (surface: UnsavedWorkSurface): boolean =>
  surface === "chat-draft" || surface === "waiting-change";

/** The member's session ended, or the page is on its way out: what no editor
 *  holds does not hold up what the app does next. */
const isMemberGone = (): boolean =>
  isDocumentEnding() || (readPageMember() !== null && readsNobodySignedIn());

/** Whether the address being opened leaves the work alone. An editor asks
 *  before a download too, since one that fails replaces the page. */
const isKeptByPage = (surface: UnsavedWorkSurface): boolean => {
  const reason = pageStaysFor();
  return (
    reason === "other-app" ||
    (reason === "download" && isHeldByNoEditor(surface))
  );
};

/** Whether the browser asks before it drops work of the surface. */
export const isAskedOnClose = (surface: UnsavedWorkSurface): boolean =>
  !isKeptByPage(surface) && !isLeftWithSession(surface);

/**
 * The browser asks before it closes the tab while a change has yet to be sent:
 * it waits for the connection, or behind another change. One under way is not
 * asked about: its own next step may be to open another address.
 */
export const askBeforeLosingWaitingChange = (
  queryClient: QueryClient,
): void => {
  window.addEventListener("beforeunload", (event) => {
    if (isAskedOnClose("waiting-change") && hasWaitingChange(queryClient)) {
      event.preventDefault();
    }
  });
};

/** Whether a change has yet to be sent. */
export const hasWaitingChange = (queryClient: QueryClient): boolean =>
  queryClient
    .getMutationCache()
    .getAll()
    .some(({ state }) => state.isPaused);
