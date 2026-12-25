import { expect, test } from "bun:test";

import { commentContent, commentParts } from "@stll/api-contract/comments";

import {
  documentOfParts,
  partsOfDocument,
} from "@/components/comments/comment-document.logic";

test("a written comment opens for editing and saves back unchanged", () => {
  for (const comment of [
    { body: "One line", mentions: [] },
    {
      body: "@Eva first\n\nthen @Jan Dvořák",
      mentions: [
        { userId: "eva", start: 0, end: 4 },
        { userId: "jan", start: 17, end: 27 },
      ],
    },
  ]) {
    const document = documentOfParts(commentParts(comment));
    expect(commentContent(partsOfDocument(document))).toEqual(comment);
  }
});
