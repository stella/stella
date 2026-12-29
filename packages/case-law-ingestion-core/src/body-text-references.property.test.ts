import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { absentDecisionTextFields, TEXT_ABSENCE_REASON } from "./decision-text";
import { EMPTY_AST, toPlainTextIngestionResult } from "./ingestion-types";

/**
 * A body as a reader leaves it: whatever references remain are text the
 * court printed (a literal `&lt;`, an escaped `&amp;sect;`, a markup
 * example), since each reader decodes its publisher's encoding itself.
 */
const body = fc
  .array(
    fc.constantFrom(
      "Soud rozhodl",
      "&lt;b&gt;",
      "&amp;",
      "&amp;sect;",
      "&sect;",
      "&#167;",
      "&#x00A7;",
      "&times;",
      "<br/>",
      "a < b",
      "R&D",
      "§ 3",
      " ",
      "\n",
    ),
    { minLength: 1, maxLength: 16 },
  )
  .map((parts) => parts.join(""))
  .filter((text) => /\p{L}/u.test(text));

test("the shared text boundary leaves every reference a reader kept as printed", async () => {
  await assertProperty(
    "the shared text boundary leaves every reference a reader kept as printed",
    fc.property(body, (fulltext) => {
      const read = toPlainTextIngestionResult({
        caseNumber: "1 C 1/2026",
        court: "Court",
        country: "CZE",
        language: "cs",
        metadata: {},
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        rawHash: "fixture",
        documentAst: EMPTY_AST,
        fulltext,
      }).unwrap();
      expect(read.fulltext).toBe(fulltext);
    }),
  );
});
