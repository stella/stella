import { createContext, use, useState } from "react";
import type { PropsWithChildren } from "react";

import { panic } from "better-result";

import type { MemoryListItem } from "@/lib/memory-api";

type Draft = Pick<MemoryListItem, "content" | "kind">;
type Drafts = ReadonlyMap<string, Draft>;

const useDraftState = () => useState<Drafts>(() => new Map());
const DraftContext = createContext<ReturnType<typeof useDraftState> | null>(
  null,
);

// Local to one signed-in person's open settings page. A different matter or
// search can unmount an editor without ending the edit.
export const MemoryDrafts = ({ children }: PropsWithChildren) => (
  <DraftContext value={useDraftState()}>{children}</DraftContext>
);

export const useMemoryDrafts = () =>
  use(DraftContext) ?? panic("Memory drafts need a MemoryDrafts provider");

export const useMemoryDraft = (key: string) => {
  const [drafts, setDrafts] = useMemoryDrafts();
  const draft = drafts.get(key);
  const write = (value: Draft) => {
    setDrafts((previous) => new Map(previous).set(key, value));
  };
  const clear = () => {
    setDrafts((previous) => {
      // A late save must not erase a newer edit.
      if (previous.get(key) !== draft) {
        return previous;
      }
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
  };
  return { draft, write, clear };
};
