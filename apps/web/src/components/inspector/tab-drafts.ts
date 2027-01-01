import { create } from "zustand";

import { unsavedDraft } from "@/components/comments/comment-draft.logic";
import type { CommentDraft } from "@/components/comments/comment-draft.logic";
import { useInlinePdfTabs } from "@/components/inspector/inline-pdf-tabs";
import { holdUnsavedWork } from "@/hooks/use-unsaved-work";
import { detached } from "@/lib/detached";

/**
 * `opened`: typed over the file the tab opened. `newer`: carried over to a
 * file someone else saved meanwhile, so the two are shown compared.
 */
export type MarkdownDraftBase = "opened" | "newer";

/** `saving`: sent and not answered yet. The field need not open with it, but
 *  the text is unsaved until the server took it. */
export type NameDraft = {
  status: "typing" | "saving";
  text: string;
  /** The version of the record the typing began on. */
  updatedAt: string;
};

/** What a tab can hold that is not saved anywhere yet. */
export type TabDraft = {
  markdown?: { text: string; base: MarkdownDraftBase } | undefined;
  comment?: CommentDraft | undefined;
  /** Changes to written comments, by comment. */
  commentEdits?: Readonly<Record<string, CommentDraft>> | undefined;
  name?: NameDraft | undefined;
  workflowReason?: { text: string } | undefined;
  dismissReason?: string | undefined;
  /** The day chosen for the work, where it differs from the proposed one. */
  dueDate?: string | undefined;
  /** The text of a day that is typed and not accepted by its field. */
  typedDate?: string | undefined;
};

/** What a person types or chooses. Ending a field has a name of its own. */
type TabDraftInput = {
  [Field in keyof TabDraft]?: NonNullable<TabDraft[Field]>;
};

type TabDrafts = Readonly<Record<string, TabDraft>>;

/**
 * The unsaved input of the inspector's tabs, by tab. It outlives the panel,
 * which unmounts when another tab comes to the front, the pane folds or the
 * window becomes a phone's, and ends when the input is saved, discarded or its
 * tab closes. In memory only.
 */
export const useTabDrafts = create<TabDrafts>(() => ({}));

export const tabDraft = (tabId: string): TabDraft | undefined =>
  useTabDrafts.getState()[tabId];

export const hasTabDraft = (tabId: string): boolean =>
  tabDraft(tabId) !== undefined;

/**
 * Whether leaving loses words the person would have to write again. A day is
 * one press to choose again.
 */
const holdsText = ({
  dueDate: _day,
  typedDate: _typedDay,
  ...text
}: TabDraft): boolean =>
  Object.values(text).some((value) => value !== undefined);

let releaseUnsavedWork: (() => void) | null = null;

/** The text is unsaved work of the page, whichever screen shows it. */
const setDrafts = (drafts: TabDrafts) => {
  useTabDrafts.setState(drafts, true);
  if (!Object.values(drafts).some(holdsText)) {
    releaseUnsavedWork?.();
    releaseUnsavedWork = null;
    return;
  }
  releaseUnsavedWork ??= holdUnsavedWork("inspector-tab");
};

type TabDraftLeave =
  { type: "idle" } | { type: "confirm"; tabId: string; proceed: () => void };

export const useTabDraftLeave = create<TabDraftLeave>(() => ({
  type: "idle",
}));

export const endTabDraftLeave = () => {
  useTabDraftLeave.setState({ type: "idle" }, true);
};

const retainDrafts = (isKept: (tabId: string) => boolean) => {
  const drafts = useTabDrafts.getState();
  const kept = Object.entries(drafts).filter(([tabId]) => isKept(tabId));
  if (kept.length === Object.keys(drafts).length) {
    return;
  }
  setDrafts(Object.fromEntries(kept));
  const leave = useTabDraftLeave.getState();
  if (leave.type === "confirm" && !hasTabDraft(leave.tabId)) {
    endTabDraftLeave();
  }
};

const setTabDraft = (tabId: string, draft: TabDraft) => {
  const drafts = useTabDrafts.getState();
  if (Object.values(draft).some((value) => value !== undefined)) {
    setDrafts({ ...drafts, [tabId]: draft });
    return;
  }
  retainDrafts((id) => id !== tabId);
};

/** Keeps what a person typed or chose. */
export const updateTabDraft = (tabId: string, input: TabDraftInput) =>
  setTabDraft(tabId, { ...tabDraft(tabId), ...input });

/** Ends a field the person emptied, put back or gave up. A save that came
 *  through ends only what it sent: `endSavedTabDraft`. */
export const discardTabDraft = (tabId: string, field: keyof TabDraft) =>
  setTabDraft(tabId, { ...tabDraft(tabId), [field]: undefined });

const unlessSaved = <Value>(held: Value, saved: Value) =>
  held === saved ? undefined : held;

const unsavedEdits = (
  held: TabDraft["commentEdits"] = {},
  saved: TabDraft["commentEdits"] = {},
): TabDraft["commentEdits"] => {
  const left = Object.entries(held).flatMap(([id, edit]) => {
    const unsaved = unsavedDraft(edit, saved[id]);
    return unsaved === undefined ? [] : [[id, unsaved] as const];
  });
  return left.length === 0 ? undefined : Object.fromEntries(left);
};

/**
 * Ends what a save sent, as the tab held it at that moment. Anything typed
 * since is newer, also when the panel was opened again meanwhile, and stays.
 */
export const endSavedTabDraft = (tabId: string, saved: TabDraft) => {
  const held = tabDraft(tabId);
  if (held === undefined) {
    return;
  }
  const leave = useTabDraftLeave.getState();
  setTabDraft(tabId, {
    markdown: unlessSaved(held.markdown, saved.markdown),
    comment: unsavedDraft(held.comment, saved.comment),
    commentEdits: unsavedEdits(held.commentEdits, saved.commentEdits),
    name: unlessSaved(held.name, saved.name),
    workflowReason: unlessSaved(held.workflowReason, saved.workflowReason),
    dismissReason: unlessSaved(held.dismissReason, saved.dismissReason),
    dueDate: unlessSaved(held.dueDate, saved.dueDate),
    typedDate: unlessSaved(held.typedDate, saved.typedDate),
  } satisfies Record<keyof TabDraft, unknown>);
  // The question was about text on its way; it arrived, so the tab closes.
  if (
    leave.type === "confirm" &&
    leave.tabId === tabId &&
    !hasTabDraft(tabId)
  ) {
    leave.proceed();
  }
};

/** Cleans up after a tab the person agreed to close. */
export const dropDraftsOfMissingTabs = (openTabIds: ReadonlySet<string>) =>
  retainDrafts((id) => openTabIds.has(id));

type RequestTabDraftLeaveArgs = { tabId: string; proceed: () => void };

/** Goes on at once, or after the person agreed to lose the unsaved text. */
export const requestTabDraftLeave = ({
  tabId,
  proceed,
}: RequestTabDraftLeaveArgs) => {
  const editor = useInlinePdfTabs.getState()[tabId]?.editorRef.current;
  if (editor?.dirty) {
    const flushBeforeClose = async () => {
      const saved = await editor.flush();
      if (saved) {
        requestTextDraftLeave({ tabId, proceed });
      } else {
        useTabDraftLeave.setState(
          {
            type: "confirm",
            tabId,
            proceed: () => requestTextDraftLeave({ tabId, proceed }),
          },
          true,
        );
      }
    };
    detached(flushBeforeClose(), "inspector.close-pdf");
    return;
  }
  requestTextDraftLeave({ tabId, proceed });
};

const requestTextDraftLeave = ({
  tabId,
  proceed,
}: RequestTabDraftLeaveArgs) => {
  const draft = tabDraft(tabId);
  if (draft === undefined || !holdsText(draft)) {
    proceed();
    return;
  }
  useTabDraftLeave.setState({ type: "confirm", tabId, proceed }, true);
};
