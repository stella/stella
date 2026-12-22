import type { JSONContent } from "@tiptap/core";

/** `text` as a composer paragraph's content: its line breaks stay breaks. */
export const chatDraftTextContent = (text: string): JSONContent[] =>
  text
    .split(/\r\n?|\n/u)
    .flatMap((line, index): JSONContent[] => [
      ...(index === 0 ? [] : [{ type: "hardBreak" }]),
      ...(line === "" ? [] : [{ type: "text", text: line }]),
    ]);
