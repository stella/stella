import { useShallow } from "zustand/shallow";

import {
  discardTabDraft,
  tabDraft,
  updateTabDraft,
  useTabDrafts,
} from "@/components/inspector/tab-drafts";
import type { MarkdownDraftBase } from "@/components/inspector/tab-drafts";

/** The unsaved text of the open Markdown files, by the id of their tab. */
export const useMarkdownDraft = (tabId: string): string | undefined =>
  useTabDrafts((drafts) => drafts[tabId]?.markdown?.text);

export const useMarkdownDraftBase = (
  tabId: string,
): MarkdownDraftBase | undefined =>
  useTabDrafts((drafts) => drafts[tabId]?.markdown?.base);

export const markdownDraft = (tabId: string): string | undefined =>
  tabDraft(tabId)?.markdown?.text;

export const hasMarkdownDraft = (tabId: string): boolean =>
  markdownDraft(tabId) !== undefined;

export const useMarkdownDraftTabIds = (): readonly string[] =>
  useTabDrafts(
    useShallow((drafts) =>
      Object.keys(drafts).filter((id) => drafts[id]?.markdown !== undefined),
    ),
  );

export const keepMarkdownDraft = (tabId: string, text: string) =>
  updateTabDraft(tabId, {
    markdown: { text, base: tabDraft(tabId)?.markdown?.base ?? "opened" },
  });

/** Keeps the text over a file someone else saved after it was begun. */
export const carryMarkdownDraft = (tabId: string, text: string) =>
  updateTabDraft(tabId, { markdown: { text, base: "newer" } });

export const dropMarkdownDraft = (tabId: string) =>
  discardTabDraft(tabId, "markdown");
