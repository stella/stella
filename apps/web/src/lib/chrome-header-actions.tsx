import { useRef } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { create } from "zustand";

import { useMountEffect } from "@stll/ui/effects";

// Route-scoped header slots. The shell renders each slot once in its top bar
// and a page publishes its own content into it: its right-side actions with
// `<ChromeHeaderActions>`, the section being read, beside the document's
// title, with `<ChromeHeaderSection>`, and the button that opens a document's
// contents, among those actions, with `<ChromeHeaderContents>`. The page keeps that content inside its
// own subtree (so its handlers and state stay in scope) while the shell never
// imports the page's components: the coupling is one DOM node passed through
// a store, so vertical slices stay decoupled.

type ChromeHeaderSlotStore = {
  container: HTMLElement | null;
  setContainer: (container: HTMLElement | null) => void;
};

const createChromeHeaderSlot = (className: string) => {
  const useSlotStore = create<ChromeHeaderSlotStore>((set) => ({
    container: null,
    setContainer: (container) => set({ container }),
  }));

  // Rendered once in the app header. Registers the DOM node that pages portal
  // their content into; clears it on unmount.
  //
  // The store write is deferred to a mount effect rather than done in the `ref`
  // callback: a ref callback fires during the commit/layout sub-phase, before
  // the passive mount effects of other components have run, so writing the store
  // there notifies a portal subscriber whose `useSyncExternalStore`
  // subscription is not yet committed — React 19 flags that as a state update on a
  // component that has not mounted yet. Publishing from `useMountEffect` (passive,
  // post-commit) means every subscriber is mounted by the time the container lands.
  const Slot = () => {
    const setContainer = useSlotStore((s) => s.setContainer);
    const containerRef = useRef<HTMLDivElement>(null);

    useMountEffect(() => {
      setContainer(containerRef.current);
      return () => setContainer(null);
    });

    return <div className={className} ref={containerRef} />;
  };

  // Portals a page's content into the shell's slot. Renders nothing until the
  // slot has mounted and registered its container.
  const Content = ({ children }: { children: ReactNode }) => {
    const container = useSlotStore((s) => s.container);
    if (!container) {
      return null;
    }

    return createPortal(children, container);
  };

  return { Content, Slot };
};

export const { Content: ChromeHeaderActions, Slot: ChromeHeaderActionsSlot } =
  createChromeHeaderSlot("flex shrink-0 items-center gap-0.5");

// The row it stands in decides its width.
export const { Content: ChromeHeaderSection, Slot: ChromeHeaderSectionSlot } =
  createChromeHeaderSlot("flex min-w-0 items-center gap-1.5 empty:hidden");

// Stands among the actions; the row it stands in keeps no gap for it empty.
export const { Content: ChromeHeaderContents, Slot: ChromeHeaderContentsSlot } =
  createChromeHeaderSlot("contents");
