import type { RefObject } from "react";

import type { DocxEditorRef } from "@stll/folio-react";

// Folio refreshes its imperative handle on prop changes. The backing
// editor lasts for one mount, even when React reuses the ref on remount.
export const captureDocxEditor = (ref: RefObject<DocxEditorRef | null>) => {
  const editor = ref.current?.getEditor();
  return () => {
    const handle = ref.current;
    return editor && handle?.getEditor() === editor ? handle : null;
  };
};
