import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  readerAnnotationSpansSchema,
  strictReaderAnnotationSpansSchema,
} from "./legal-reader-annotation-input";
import { READER_ANNOTATION_MAX_SPANS } from "./legal-reader-annotations";

const span = { blockAnchorId: "a", startOffset: 0, endOffset: 1, quote: "č" };

test("both reader inputs restore missing context and enforce span counts", () => {
  for (const schema of [
    readerAnnotationSpansSchema,
    strictReaderAnnotationSpansSchema,
  ]) {
    expect(v.parse(schema, [span])).toEqual([
      { ...span, quotePrefix: "", quoteSuffix: "" },
    ]);
    const full = Array.from(
      { length: READER_ANNOTATION_MAX_SPANS },
      () => span,
    );
    expect(v.safeParse(schema, full).success).toBe(true);
    expect(v.safeParse(schema, [...full, span]).success).toBe(false);
    expect(v.safeParse(schema, []).success).toBe(false);
  }
});

test("only the strict input rejects unknown span fields", () => {
  const extra = [{ ...span, extra: true }];
  expect(v.parse(readerAnnotationSpansSchema, extra)).toEqual(
    v.parse(readerAnnotationSpansSchema, [span]),
  );
  expect(v.safeParse(strictReaderAnnotationSpansSchema, extra).success).toBe(
    false,
  );
});
