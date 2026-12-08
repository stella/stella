import { expect, test } from "bun:test";

import {
  nameReaderAnswerParagraphs,
  readerAnswerParagraphNaming,
} from "./reader-answer-paragraph-names";

const OPEN = "00000000-0000-4000-8000-000000000002";

const naming = readerAnswerParagraphNaming({
  decisionId: OPEN,
  paragraphs: [
    { paragraphId: "n10", number: 10 },
    { paragraphId: "n12" },
    { paragraphId: "17", number: 17 },
  ],
  citations: [{ decisionId: OPEN, paragraphId: "n10" }],
  thread: [],
});

test("prose names a paragraph by its printed number; its marker keeps the anchor", () => {
  expect(
    nameReaderAnswerParagraphs(
      `Odstavec n10 [[${OPEN}#n10]], n10a a n12 zůstávají.`,
      naming,
    ),
  ).toBe(`Odstavec 10 [[${OPEN}#n10]], n10a a n12 zůstávají.`);
});

test("code, a link's destination and an address are never renamed", () => {
  expect(
    nameReaderAnswerParagraphs(
      "`n10` [viz](https://example.test/n10) HTTPS://example.test/n10 www.example.test/n10 n10",
      naming,
    ),
  ).toBe(
    "`n10` [viz](https://example.test/n10) HTTPS://example.test/n10 www.example.test/n10 10",
  );
});
