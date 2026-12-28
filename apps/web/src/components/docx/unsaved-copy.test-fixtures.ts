import { createEmptyDocument } from "@stll/folio-react";

import type { CopiedEditor } from "./unsaved-copy-file";

/** The document an editor shows, whether or not it can write it. */
export const createCopiedEditor = (
  text: string,
  getDocument: CopiedEditor["getDocument"] = () =>
    createEmptyDocument({ initialText: text }),
): CopiedEditor => ({
  getDocument,
  getEditorRef: () => ({
    getState: () => ({
      doc: { content: { size: text.length }, textBetween: () => text },
    }),
  }),
});
