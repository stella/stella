import type { JSONContent } from "@tiptap/react";

import type { CommentPart } from "@stll/api-contract/comments";

/** What the comment box holds, as parts: each paragraph is a line. */
export const partsOfDocument = (content: JSONContent): CommentPart[] => {
  if (content.type === "text") {
    return [{ type: "text", text: content.text ?? "" }];
  }
  if (content.type === "mention") {
    return [
      {
        type: "person",
        userId: String(content.attrs?.["id"]),
        name: String(content.attrs?.["label"]),
      },
    ];
  }
  if (content.content === undefined) {
    return [];
  }
  return content.content.flatMap((child, index) =>
    child.type === "paragraph" && index > 0
      ? [{ type: "text" as const, text: "\n" }, ...partsOfDocument(child)]
      : partsOfDocument(child),
  );
};

/** The document that holds `parts`, to edit a written comment. */
export const documentOfParts = (parts: readonly CommentPart[]): JSONContent => {
  let line: JSONContent[] = [];
  const lines = [line];
  for (const part of parts) {
    if (part.type === "person") {
      line.push({
        type: "mention",
        attrs: { id: part.userId, label: part.name },
      });
      continue;
    }
    for (const [index, text] of part.text.split("\n").entries()) {
      if (index > 0) {
        line = [];
        lines.push(line);
      }
      if (text !== "") {
        line.push({ type: "text", text });
      }
    }
  }
  return {
    type: "doc",
    content: lines.map((content) => ({ type: "paragraph", content })),
  };
};
