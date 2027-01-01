import type { RefObject } from "react";

import { create } from "zustand";

import type { InlinePdfEditorHandle } from "@/components/pdf/inline-pdf-viewer";
import type {
  InlinePdfReceipt,
  InlinePdfSource,
} from "@/lib/pdf/page-editor/use-inline-pdf-save";

type PdfTabSession = {
  dirty: boolean;
  source: InlinePdfSource;
  editorRef: RefObject<Pick<
    InlinePdfEditorHandle,
    "dirty" | "flush" | "downloadField"
  > | null>;
  receipt: InlinePdfReceipt | null;
};

export const useInlinePdfTabs = create<Readonly<Record<string, PdfTabSession>>>(
  () => ({}),
);

export const hasUnsavedPdfEdits = (tabId: string): boolean => {
  const session = useInlinePdfTabs.getState()[tabId];
  return session?.dirty === true || session?.editorRef.current?.dirty === true;
};

export const releaseInlinePdfTab = (tabId: string) => {
  const { [tabId]: session, ...otherTabs } = useInlinePdfTabs.getState();
  if (session) {
    useInlinePdfTabs.setState(otherTabs, true);
  }
  return session?.receipt;
};

/** One entry per hold, so overlapping holds of a tab end one by one. */
const useInlinePdfHolds = create<readonly { tabId: string }[]>(() => []);

/** Whether the tab's PDF takes no edits for now: it is opening elsewhere. */
export const useIsInlinePdfHeld = (tabId: string) =>
  useInlinePdfHolds((holds) => holds.some((hold) => hold.tabId === tabId));

/** Stops edits in the tab's PDF until the returned release. */
export const holdInlinePdf = (tabId: string): (() => void) => {
  const hold = { tabId };
  useInlinePdfHolds.setState([...useInlinePdfHolds.getState(), hold], true);
  return () => {
    useInlinePdfHolds.setState(
      useInlinePdfHolds.getState().filter((other) => other !== hold),
      true,
    );
  };
};
