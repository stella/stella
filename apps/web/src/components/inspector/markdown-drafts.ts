import { create } from "zustand";
import { useShallow } from "zustand/shallow";

/**
 * The unsaved text of the open Markdown files, by the id of their inspector
 * tab. It outlives the viewer, which unmounts with a folded pane, and ends
 * when the text is saved, discarded or its tab closes. In memory only.
 */
const useMarkdownDrafts = create<Readonly<Record<string, string>>>(() => ({}));

export const useMarkdownDraft = (tabId: string): string | undefined =>
  useMarkdownDrafts((drafts) => drafts[tabId]);

export const useMarkdownDraftTabIds = (): readonly string[] =>
  useMarkdownDrafts(useShallow((drafts) => Object.keys(drafts)));

export const keepMarkdownDraft = (tabId: string, text: string) => {
  useMarkdownDrafts.setState({ [tabId]: text });
};

const retainDrafts = (isKept: (tabId: string) => boolean) => {
  const drafts = useMarkdownDrafts.getState();
  const kept = Object.entries(drafts).filter(([tabId]) => isKept(tabId));
  if (kept.length < Object.keys(drafts).length) {
    useMarkdownDrafts.setState(Object.fromEntries(kept), true);
  }
};

export const dropMarkdownDraft = (tabId: string) =>
  retainDrafts((id) => id !== tabId);

/** A closed tab takes its draft along, wherever it was closed. */
export const dropMarkdownDraftsOfMissingTabs = (
  openTabIds: ReadonlySet<string>,
) => retainDrafts((id) => openTabIds.has(id));

type MarkdownDraftLeave =
  { type: "idle" } | { type: "confirm"; proceed: () => void };

export const useMarkdownDraftLeave = create<MarkdownDraftLeave>(() => ({
  type: "idle",
}));

export const endMarkdownDraftLeave = () => {
  useMarkdownDraftLeave.setState({ type: "idle" }, true);
};

type RequestMarkdownDraftLeaveArgs = { tabId: string; proceed: () => void };

/** Goes on at once, or after the person agreed to lose the unsaved text. */
export const requestMarkdownDraftLeave = ({
  tabId,
  proceed,
}: RequestMarkdownDraftLeaveArgs) => {
  if (!Object.hasOwn(useMarkdownDrafts.getState(), tabId)) {
    proceed();
    return;
  }
  useMarkdownDraftLeave.setState({ type: "confirm", proceed }, true);
};
