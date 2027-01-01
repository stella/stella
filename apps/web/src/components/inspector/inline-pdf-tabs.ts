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

export const releaseInlinePdfTab = (tabId: string) => {
  const { [tabId]: session, ...otherTabs } = useInlinePdfTabs.getState();
  if (session) {
    useInlinePdfTabs.setState(otherTabs, true);
  }
  return session?.receipt;
};
