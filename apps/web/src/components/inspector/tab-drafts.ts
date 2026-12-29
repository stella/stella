import { create } from "zustand";

import type { CommentContent } from "@stll/api-contract/comments";

import { holdUnsavedWork } from "@/hooks/use-unsaved-work";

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
  comment?: CommentContent | undefined;
  /** Changes to written comments, by comment. */
  commentEdits?: Readonly<Record<string, CommentContent>> | undefined;
  name?: NameDraft | undefined;
  workflowReason?: { text: string } | undefined;
  dismissReason?: string | undefined;
  /** The day chosen for the work, where it differs from the proposed one. */
  dueDate?: string | undefined;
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
 * Whether leaving loses words the person would have to write again. A chosen
 * day is one press to choose again.
 */
const holdsText = ({ dueDate: _, ...text }: TabDraft): boolean =>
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

/** Changes what a tab holds; `undefined` ends a field. */
export const updateTabDraft = (tabId: string, change: TabDraft) => {
  const drafts = useTabDrafts.getState();
  const draft = { ...drafts[tabId], ...change };
  if (Object.values(draft).some((value) => value !== undefined)) {
    setDrafts({ ...drafts, [tabId]: draft });
    return;
  }
  const leave = useTabDraftLeave.getState();
  const isNameSaved = drafts[tabId]?.name?.status === "saving";
  retainDrafts((id) => id !== tabId);
  // The question was about a name on its way; it arrived, so the tab closes.
  if (isNameSaved && leave.type === "confirm" && leave.tabId === tabId) {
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
  const draft = tabDraft(tabId);
  if (draft === undefined || !holdsText(draft)) {
    proceed();
    return;
  }
  useTabDraftLeave.setState({ type: "confirm", tabId, proceed }, true);
};
