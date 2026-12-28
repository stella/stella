import { create } from "zustand";
import { useShallow } from "zustand/shallow";

import { holdUnsavedWork } from "@/hooks/use-unsaved-work";

/**
 * `opened`: typed over the file the tab opened. `newer`: carried over to a
 * file someone else saved meanwhile, so the two are shown compared.
 */
type MarkdownDraftBase = "opened" | "newer";

type MarkdownDraftEntry = { text: string; base: MarkdownDraftBase };

/**
 * The unsaved text of the open Markdown files, by the id of their inspector
 * tab. It outlives the viewer, which unmounts with a folded pane, and ends
 * when the text is saved, discarded or its tab closes. In memory only.
 */
const useMarkdownDrafts = create<Readonly<Record<string, MarkdownDraftEntry>>>(
  () => ({}),
);

export const useMarkdownDraft = (tabId: string): string | undefined =>
  useMarkdownDrafts((drafts) => drafts[tabId]?.text);

export const useMarkdownDraftBase = (
  tabId: string,
): MarkdownDraftBase | undefined =>
  useMarkdownDrafts((drafts) => drafts[tabId]?.base);

export const markdownDraft = (tabId: string): string | undefined =>
  useMarkdownDrafts.getState()[tabId]?.text;

export const hasMarkdownDraft = (tabId: string): boolean =>
  markdownDraft(tabId) !== undefined;

export const useMarkdownDraftTabIds = (): readonly string[] =>
  useMarkdownDrafts(useShallow((drafts) => Object.keys(drafts)));

let releaseUnsavedWork: (() => void) | null = null;

/** The text is unsaved work of the page, whichever screen shows it. */
const setDrafts = (drafts: Readonly<Record<string, MarkdownDraftEntry>>) => {
  useMarkdownDrafts.setState(drafts, true);
  if (Object.keys(drafts).length === 0) {
    releaseUnsavedWork?.();
    releaseUnsavedWork = null;
    return;
  }
  releaseUnsavedWork ??= holdUnsavedWork("markdown-file");
};

export const keepMarkdownDraft = (tabId: string, text: string) => {
  const drafts = useMarkdownDrafts.getState();
  setDrafts({
    ...drafts,
    [tabId]: { text, base: drafts[tabId]?.base ?? "opened" },
  });
};

/** Keeps the text over a file someone else saved after it was begun. */
export const carryMarkdownDraft = (tabId: string, text: string) => {
  setDrafts({
    ...useMarkdownDrafts.getState(),
    [tabId]: { text, base: "newer" },
  });
};

type MarkdownDraftLeave =
  { type: "idle" } | { type: "confirm"; tabId: string; proceed: () => void };

export const useMarkdownDraftLeave = create<MarkdownDraftLeave>(() => ({
  type: "idle",
}));

export const endMarkdownDraftLeave = () => {
  useMarkdownDraftLeave.setState({ type: "idle" }, true);
};

const retainDrafts = (isKept: (tabId: string) => boolean) => {
  const drafts = useMarkdownDrafts.getState();
  const kept = Object.entries(drafts).filter(([tabId]) => isKept(tabId));
  if (kept.length === Object.keys(drafts).length) {
    return;
  }
  setDrafts(Object.fromEntries(kept));
  const leave = useMarkdownDraftLeave.getState();
  if (leave.type === "confirm" && !hasMarkdownDraft(leave.tabId)) {
    endMarkdownDraftLeave();
  }
};

export const dropMarkdownDraft = (tabId: string) =>
  retainDrafts((id) => id !== tabId);

/** Cleans up after a tab the person agreed to close. */
export const dropMarkdownDraftsOfMissingTabs = (
  openTabIds: ReadonlySet<string>,
) => retainDrafts((id) => openTabIds.has(id));

type RequestMarkdownDraftLeaveArgs = { tabId: string; proceed: () => void };

/** Goes on at once, or after the person agreed to lose the unsaved text. */
export const requestMarkdownDraftLeave = ({
  tabId,
  proceed,
}: RequestMarkdownDraftLeaveArgs) => {
  if (!hasMarkdownDraft(tabId)) {
    proceed();
    return;
  }
  useMarkdownDraftLeave.setState({ type: "confirm", tabId, proceed }, true);
};
