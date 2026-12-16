import { create } from "zustand";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { InspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  nextPdfRecency,
  samePdfRecency,
} from "@/components/inspector/pdf-recency.logic";

type PdfRecencyStore = {
  /** PDF tabs to keep mounted, most recently viewed first. */
  ids: readonly string[];
};

const recencyAfter = (
  { tabs, activeId }: Pick<InspectorTabsStore, "tabs" | "activeId">,
  previous: readonly string[],
): readonly string[] =>
  nextPdfRecency({
    previous,
    openPdfIds: new Set(
      tabs.filter((tab) => tab.type === "pdf").map((tab) => tab.id),
    ),
    activePdfId:
      tabs.find((tab) => tab.id === activeId)?.type === "pdf" ? activeId : null,
  });

export const usePdfRecencyStore = create<PdfRecencyStore>()(() => ({
  ids: recencyAfter(useInspectorTabsStore.getState(), []),
}));

// The order follows the tabs store: each activation or closed tab updates it
// once, outside any render.
useInspectorTabsStore.subscribe((state, previousState) => {
  if (
    state.tabs === previousState.tabs &&
    state.activeId === previousState.activeId
  ) {
    return;
  }
  const { ids } = usePdfRecencyStore.getState();
  const next = recencyAfter(state, ids);
  if (!samePdfRecency(next, ids)) {
    usePdfRecencyStore.setState({ ids: next });
  }
});
