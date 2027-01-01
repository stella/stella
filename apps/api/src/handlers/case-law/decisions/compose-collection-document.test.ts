import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { parseCzNsSbirkaText as uncheckedParseCzNsSbirkaText } from "@stll/case-law-parsers/cz-ns-sbirka";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import type {
  Block,
  Inline,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { hasUsableAst, plainTextOf } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import type { CollectionDocumentPart } from "@/api/lib/legal-search/collection-document-part";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";

import {
  composeCollectionDocument,
  planCollectionDocument,
} from "./compose-collection-document";
import type {
  CollectionPublication,
  LoadedCollectionPublication,
} from "./compose-collection-document";

const identity = {
  caseNumber: "Ra 2025/01/0001",
  court: "Verwaltungsgerichtshof",
  ecli: null,
  decisionDate: "2025-01-02",
  decisionType: "decision",
};

const paragraph = (text: string, id: string) =>
  ({
    type: "paragraph",
    id,
    anchorId: id,
    plainText: text,
    inlines: [{ type: "text", text }],
  }) satisfies Block;

const publication = (
  sourceDocumentId: string,
  documentPart: CollectionDocumentPart,
) =>
  ({
    source: {
      id: "018f39de-0001-7000-8000-000000000001",
      adapterKey: "at-vwgh",
      name: "Austrian collection fixture",
      allowsDerivedAi: true,
    },
    sourceDocumentId,
    sourceUrl: `https://example.test/collection/${sourceDocumentId}`,
    retrievedAt: "2026-01-01T12:00:00.000Z",
    documentPart,
  }) satisfies CollectionPublication;

const body = (texts: readonly string[], postId: string) => {
  // Publisher-local identities repeat in separate retained posts.
  const blocks = texts.map((text, index) => paragraph(text, `block-${index}`));
  return {
    text: texts.join("\n\n"),
    sections: [],
    ast: {
      version: 1,
      source: {
        system: "at-vwgh",
        documentId: postId,
        webUrl: `https://example.test/collection/${postId}`,
        printUrl: "",
      },
      metadata: { ...identity, keywords: [], statutes: ["Actual statute"] },
      blocks,
    },
  } satisfies CorpusPayload;
};

const section = (
  sectionNumber: number,
  text = `Section ${sectionNumber}`,
  postId = `post-${sectionNumber}`,
) =>
  ({
    publication: publication(postId, {
      extent: "section",
      sectionNumber,
      firstBlock: 1,
      afterLastBlock: 2,
      collectionLabel: "Printed collection label",
      legalSentence: `Actual headnote ${sectionNumber}`,
      keywords: [`Keyword ${sectionNumber}`],
    }),
    payload: body(["Common opening", text, "Common closing"], postId),
  }) satisfies LoadedCollectionPublication;

const compose = (publications: readonly LoadedCollectionPublication[]) =>
  composeCollectionDocument({
    decisionId: "fixture-decision",
    identity,
    publications,
  });

const withOpening = (
  part: ReturnType<typeof section>,
  inlines: Inline[],
  role?: ParagraphRole,
) => ({
  publication: part.publication,
  payload: {
    ...part.payload,
    ast: {
      ...part.payload.ast,
      blocks: part.payload.ast.blocks.map((block, index) =>
        index === 0
          ? { ...block, role, inlines, plainText: plainTextOf(inlines) }
          : block,
      ),
    },
  },
});

const listOpening = [
  { type: "text", text: "1. A long item" },
  { type: "line-break" },
  { type: "text", text: "2. Next item" },
] satisfies Inline[];

test("a complete retained edition can consist solely of blocks with a late caption", () => {
  const { ast } = body(["Judgment", "Publisher caption"], "4912");
  const payload = {
    text: null,
    sections: null,
    ast: {
      ...ast,
      blocks: ast.blocks.map((block, index) =>
        index === 1 ? { ...block, role: "apparatus" as const } : block,
      ),
    },
  };
  const result = compose([
    {
      publication: publication("4912", {
        extent: "complete",
        legalSentence: null,
        keywords: [],
      }),
      payload,
    },
  ]).unwrap();
  expect(result.payload).toBe(payload);
});

test("a retained collection keeps the caption following its numbered section", () => {
  const part = section(1);
  const { ast } = part.payload;
  const result = compose([
    {
      publication: part.publication,
      payload: {
        ...part.payload,
        ast: {
          ...ast,
          blocks: ast.blocks.map((block, index) =>
            index === 2 ? { ...block, role: "apparatus" } : block,
          ),
        },
      },
    },
  ]).unwrap();
  expect(result.payload.ast?.blocks.at(-1)).toMatchObject({
    role: "apparatus",
    plainText: "Common closing",
  });
});

test("list wrapping retains an original layout and attributes both variants", () => {
  const first = withOpening(section(1), listOpening);
  const second = withOpening(section(2), [
    { type: "text", text: "1. A" },
    { type: "line-break" },
    { type: "text", text: "long item" },
    { type: "line-break" },
    { type: "text", text: "2. Next item" },
  ]);
  const result = compose([second, first]).unwrap(
    "Expected wrapping variants to compose",
  );
  expect(result.payload.ast?.blocks.at(0)?.plainText).toBe(
    plainTextOf(listOpening),
  );
  expect(
    result.contextLayouts.map(({ representation }) => representation),
  ).toEqual(["displayed", "alternate-wrapping"]);
  expect(new Set(result.contextLayouts.map(({ sha256 }) => sha256)).size).toBe(
    2,
  );
  expect(second.payload.ast.blocks.at(0)?.plainText).toBe(
    "1. A\nlong item\n2. Next item",
  );
});

test("case-law.collection-list-wrapping-preserves-original", async () => {
  await assertProperty(
    "case-law.collection-list-wrapping-preserves-original",
    fc.property(
      fc.array(fc.constantFrom("Alpha", "Beta", "Gamma"), {
        minLength: 2,
        maxLength: 8,
      }),
      fc.nat(),
      (words, offset) => {
        const split = 1 + (offset % (words.length - 1));
        const original = [
          { type: "text", text: `1. ${words.join(" ")}` },
          { type: "line-break" },
          { type: "text", text: "2. End" },
        ] satisfies Inline[];
        const wrapped = [
          { type: "text", text: `1. ${words.slice(0, split).join(" ")}` },
          { type: "line-break" },
          { type: "text", text: words.slice(split).join(" ") },
          { type: "line-break" },
          { type: "text", text: "2. End" },
        ] satisfies Inline[];
        const result = compose([
          withOpening(section(2), wrapped),
          withOpening(section(1), original),
        ]).unwrap(
          "Expected list wrapping to retain its original representation",
        );
        expect(result.payload.ast?.blocks.at(0)?.plainText).toBe(
          plainTextOf(original),
        );
        expect(
          result.contextLayouts.map(({ representation }) => representation),
        ).toEqual(["displayed", "alternate-wrapping"]);
      },
    ),
  );
});

test.each([
  {
    original: [
      { type: "text", text: "First" },
      { type: "line-break" },
      { type: "text", text: "Next" },
    ] satisfies Inline[],
    variant: [{ type: "text", text: "First Next" }] satisfies Inline[],
  },
  {
    original: listOpening,
    variant: [
      { type: "bold", children: [{ type: "text", text: "1. A long item" }] },
      { type: "line-break" },
      { type: "text", text: "2. Next item" },
    ] satisfies Inline[],
  },
  {
    original: [
      {
        type: "link",
        href: "https://example.test/first",
        children: [{ type: "text", text: "1. A long item" }],
      },
    ] satisfies Inline[],
    variant: [
      {
        type: "link",
        href: "https://example.test/second",
        children: [{ type: "text", text: "1. A long item" }],
      },
    ] satisfies Inline[],
  },
])(
  "structural context differences remain conflicts %#",
  ({ original, variant }) => {
    const result = compose([
      withOpening(section(1), original),
      withOpening(section(2), variant),
    ]);
    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return panic("Expected a structural context conflict");
    }
    expect(result.error.reason).toBe("common-context-conflict");
    return undefined;
  },
);

test("quoted context and competing same-ordinal sections retain exact layout", () => {
  const wrapped = [
    { type: "text", text: "1. A" },
    { type: "line-break" },
    { type: "text", text: "long item" },
    { type: "line-break" },
    { type: "text", text: "2. Next item" },
  ] satisfies Inline[];
  expect(
    Result.isError(
      compose([
        withOpening(section(1), listOpening, "quote"),
        withOpening(section(2), wrapped, "quote"),
      ]),
    ),
  ).toBe(true);
  const result = compose([
    section(1, "1. A long item", "first"),
    section(1, "1. A\nlong item", "second"),
  ]);
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    return panic("Expected an exact section conflict");
  }
  expect(result.error.reason).toBe("section-conflict");
  return undefined;
});

test("printed list depth remains a structural context boundary", () => {
  const second = withOpening(section(2), listOpening);
  const result = compose([
    withOpening(section(1), listOpening),
    {
      publication: second.publication,
      payload: {
        ...second.payload,
        ast: {
          ...second.payload.ast,
          blocks: second.payload.ast.blocks.map((block, index) =>
            index === 0 ? { ...block, listDepth: 1 as const } : block,
          ),
        },
      },
    },
  ]);
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    return panic("Expected list depth to remain structural");
  }
  expect(result.error.reason).toBe("common-context-conflict");
  return undefined;
});

test("Austrian collection sections retain common context once in printed order", () => {
  const parts = [section(1), section(2), section(3)];
  const result = compose(parts.toReversed());
  expect(Result.isOk(result)).toBe(true);
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.plan.extent).toBe("section");
  expect(result.value.payload.text).toBe(
    "Common opening\n\nSection 1\n\nSection 2\n\nSection 3\n\nCommon closing",
  );
  expect(
    result.value.plan.publications.map(
      ({ sourceDocumentId }) => sourceDocumentId,
    ),
  ).toEqual(["post-1", "post-2", "post-3"]);
  const ast = result.value.payload.ast;
  if (!hasUsableAst(ast)) {
    panic("Expected composed decision AST");
  }
  expect(ast.blocks).toHaveLength(5);
  expect(new Set(ast.blocks.map(({ id }) => id)).size).toBe(5);
  expect(
    result.value.payload.sections?.map(({ text }) => text).join("\n"),
  ).toContain("Section 2");
  expect(
    parts.map(
      ({ publication: original }) => original.documentPart.legalSentence,
    ),
  ).toEqual(["Actual headnote 1", "Actual headnote 2", "Actual headnote 3"]);
  if (ast.metadata.type === "guidance") {
    panic("Expected composed decision metadata");
  }
  expect(ast.metadata.keywords).toEqual([
    "Keyword 1",
    "Keyword 2",
    "Keyword 3",
  ]);
});

test("an explicit complete edition wins without composing partial context", () => {
  const complete = {
    publication: publication("4912", {
      extent: "complete",
      legalSentence: null,
      keywords: [],
    }),
    payload: body(["Full official edition", "All retained sections"], "4912"),
  } satisfies LoadedCollectionPublication;
  const conflictingPart = section(1);
  const result = compose([
    conflictingPart,
    complete,
    section(2, "Different part"),
  ]);
  expect(Result.isOk(result)).toBe(true);
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.plan.extent).toBe("complete");
  expect(
    result.value.plan.publications.map(
      ({ sourceDocumentId }) => sourceDocumentId,
    ),
  ).toEqual(["4912"]);
  expect(result.value.payload).toBe(complete.payload);
});

test("identical duplicate numbered sections keep every post but repeat no text", () => {
  const result = compose([section(1), section(1, "Section 1", "another-post")]);
  expect(Result.isOk(result)).toBe(true);
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value.plan.publications).toHaveLength(2);
  expect(result.value.payload.text).toBe(
    "Common opening\n\nSection 1\n\nCommon closing",
  );
});

test("different text for one printed section is a conflict", () => {
  const result = compose([
    section(1),
    section(1, "Conflicting text", "another-post"),
  ]);
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    panic("Expected section conflict");
  }
  expect(result.error.reason).toBe("section-conflict");
});

test("different common context is a conflict", () => {
  const other = section(2);
  const result = compose([
    section(1),
    {
      publication: other.publication,
      payload: body(
        ["Different opening", "Section 2", "Common closing"],
        "post-2",
      ),
    },
  ]);
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    panic("Expected common-context conflict");
  }
  expect(result.error.reason).toBe("common-context-conflict");
});

test("different collection sources and labels are not stitched together", () => {
  const first = section(1);
  const second = section(2);
  const anotherSource = {
    ...second.publication,
    source: {
      ...second.publication.source,
      id: "018f39de-0001-7000-8000-000000000002",
    },
  };
  const plan = planCollectionDocument([first.publication, anotherSource]);
  expect(
    plan?.publications.map(({ sourceDocumentId }) => sourceDocumentId),
  ).toEqual(["post-1"]);
  const anotherLabel = publication("post-2", {
    extent: "section",
    sectionNumber: 2,
    firstBlock: 1,
    afterLastBlock: 2,
    collectionLabel: "Another edition",
    legalSentence: null,
    keywords: [],
  });
  expect(
    planCollectionDocument([first.publication, anotherLabel])?.publications.map(
      ({ sourceDocumentId }) => sourceDocumentId,
    ),
  ).toEqual(["post-1"]);
});

test("a single section remains partial and unclassified content stays unclassified", () => {
  expect(planCollectionDocument([section(1).publication])?.extent).toBe(
    "section",
  );
  expect(
    planCollectionDocument([
      publication("whole-looking", {
        extent: "unclassified",
        legalSentence: null,
        keywords: [],
      }),
    ])?.extent,
  ).toBe("unclassified");
});

test("out-of-range retained offsets fail instead of reading empty text", () => {
  const loaded = section(1);
  const invalid = publication("post-1", {
    extent: "section",
    sectionNumber: 1,
    firstBlock: 1,
    afterLastBlock: 20,
    collectionLabel: "Printed label",
    legalSentence: null,
    keywords: [],
  });
  const result = compose([{ publication: invalid, payload: loaded.payload }]);
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    panic("Expected invalid section");
  }
  expect(result.error.reason).toBe("invalid-section");
});

test("duplicate publication identities are refused before payload selection", () => {
  const loaded = section(1);
  const result = compose([loaded, loaded]);
  expect(Result.isError(result)).toBe(true);
  if (Result.isOk(result)) {
    panic("Expected duplicate publication");
  }
  expect(result.error.reason).toBe("duplicate-publication");
});

test("case-law.collection-section-order-and-duplicate-invariance", async () => {
  await assertProperty(
    "case-law.collection-section-order-and-duplicate-invariance",
    fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 100 }), {
        minLength: 1,
        maxLength: 12,
      }),
      (ordinals) => {
        const publications = ordinals.flatMap((ordinal) => [
          section(ordinal),
          section(ordinal, `Section ${ordinal}`, `duplicate-${ordinal}`),
        ]);
        const result = compose(publications);
        if (Result.isError(result)) {
          return panic("Expected coherent generated sections");
        }
        const ordered = ordinals.toSorted((left, right) => left - right);
        expect(result.value.payload.text).toBe(
          [
            "Common opening",
            ...ordered.map((ordinal) => `Section ${ordinal}`),
            "Common closing",
          ].join("\n\n"),
        );
        expect(result.value.plan.publications).toHaveLength(
          publications.length,
        );
        const ast = result.value.payload.ast;
        if (!hasUsableAst(ast)) {
          return panic("Expected canonical generated AST");
        }
        expect(new Set(ast.blocks.map(({ id }) => id)).size).toBe(
          ordered.length + 2,
        );
        return undefined;
      },
    ),
  );
});

const parseCzNsSbirkaText = guardParser(uncheckedParseCzNsSbirkaText);

const parseSbirkaSection = ({
  postId,
  html,
  legacyRead,
}: {
  postId: string;
  html: string;
  legacyRead?: boolean;
}): LoadedCollectionPublication => {
  const parsed = parseCzNsSbirkaText(
    html,
    {
      postId,
      sourceUrl: `https://sbirka.nsoud.cz/sbirka/${postId}/`,
      caseNumber: "Ts 1/2003",
      ecli: undefined,
      court: "Nejvyšší soud",
      decisionDate: "2004-01-01",
      decisionType: "rozhodnutí",
      keywords: ["Dokazování"],
      statutes: [],
    },
    legacyRead === undefined ? undefined : { legacyRead },
  );
  if (Result.isError(parsed)) {
    throw parsed.error;
  }
  const edition = parsed.value.reportEdition;
  if (edition?.extent !== "section") {
    return panic(`Expected section edition for post ${postId}`);
  }
  return {
    publication: {
      source: {
        id: "018f39de-0001-7000-8000-000000000099",
        adapterKey: "cz-ns-sbirka",
        name: "Sbírka soudních rozhodnutí a stanovisek",
        allowsDerivedAi: true,
      },
      sourceDocumentId: postId,
      sourceUrl: `https://sbirka.nsoud.cz/sbirka/${postId}/`,
      retrievedAt: "2026-01-01T12:00:00.000Z",
      documentPart: {
        extent: "section",
        sectionNumber: edition.sectionPart.sectionNumber,
        firstBlock: edition.sectionPart.firstBlock,
        afterLastBlock: edition.sectionPart.afterLastBlock,
        collectionLabel: edition.sectionPart.collectionLabel,
        legalSentence: `Právní věta ${edition.sectionPart.sectionNumber}`,
        keywords: [`Heslo ${edition.sectionPart.sectionNumber}`],
      },
    },
    payload: {
      text: parsed.value.fulltext,
      sections: parsed.value.sections ?? [],
      ast: parsed.value.documentAst,
    },
  };
};

const sbirkaReportHtml = ({
  obsah,
  chapterOne = `<p>I. ÚVOD</p>`,
  intro = `<p>Úvodní odstavec.</p>`,
  sectionHtml,
  closing = `<p>Společný závěr.</p>`,
}: {
  obsah: string;
  chapterOne?: string;
  intro?: string;
  sectionHtml: string;
  closing?: string;
}) =>
  [
    `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>`,
    `<p>Č. 5</p>`,
    `<p>${obsah}</p>`,
    chapterOne,
    intro,
    `<p>II. ROZHODNUTÍ</p>`,
    sectionHtml,
    `<p>III. ZÁVĚR</p>`,
    closing,
  ].join("");

test("split-block OBSAH with different line wrapping composes and preserves both layouts", () => {
  const first = parseSbirkaSection({
    postId: "101",
    html: sbirkaReportHtml({
      obsah:
        "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. Dlouhá položka<br>2. Další položka<br>III. Závěr",
      sectionHtml: `<p>1. Dlouhá položka</p><p>Obsah prvního oddílu.</p>`,
    }),
  });
  const second = parseSbirkaSection({
    postId: "102",
    html: sbirkaReportHtml({
      obsah:
        "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. Dlouhá<br>položka<br>2. Další položka<br>III. Závěr",
      sectionHtml: `<p>2. Další položka</p><p>Obsah druhého oddílu.</p>`,
    }),
  });
  const composed = compose([second, first]).unwrap(
    "Expected wrapped split-block OBSAH posts to compose",
  );
  expect(
    composed.payload.ast?.blocks.map((block) => block.plainText),
  ).toContain("1. Dlouhá položka");
  expect(
    composed.payload.ast?.blocks.map((block) => block.plainText),
  ).toContain("Obsah druhého oddílu.");
  expect(
    composed.contextLayouts.map(({ representation }) => representation),
  ).toEqual(["displayed", "alternate-wrapping"]);
  expect(
    new Set(composed.contextLayouts.map(({ sha256 }) => sha256)).size,
  ).toBe(2);
});

test("split-block OBSAH composes when the final OBSAH item or bold item wraps across <br>", () => {
  const first = parseSbirkaSection({
    postId: "103",
    html: sbirkaReportHtml({
      obsah:
        "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br><strong>1. Dlouhá položka</strong><br>III. Závěr a doporučení",
      sectionHtml: `<p>1. Dlouhá položka</p><p>Obsah prvního oddílu.</p>`,
    }).replace("<p>III. ZÁVĚR</p>", "<p>III. ZÁVĚR A DOPORUČENÍ</p>"),
  });
  const second = parseSbirkaSection({
    postId: "104",
    html: sbirkaReportHtml({
      obsah:
        "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br><strong>1. Dlouhá<br>položka</strong><br>III. Závěr a<br>doporučení",
      sectionHtml: `<p>2. Další položka</p><p>Obsah druhého oddílu.</p>`,
    }).replace("<p>III. ZÁVĚR</p>", "<p>III. ZÁVĚR A DOPORUČENÍ</p>"),
  });
  const composed = compose([first, second]).unwrap(
    "Expected wrapped final and bold OBSAH lines to compose",
  );
  expect(
    composed.contextLayouts.map(({ representation }) => representation),
  ).toEqual(["displayed", "alternate-wrapping"]);
});

test("a legacy single-block OBSAH part composes beside a split-block part in either order", () => {
  const obsah =
    "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. Dlouhá položka<br>2. Další položka<br>III. Závěr";
  const legacyPart = parseSbirkaSection({
    postId: "201",
    legacyRead: true,
    html: sbirkaReportHtml({
      obsah,
      sectionHtml: `<p>1. Dlouhá položka</p><p>Obsah prvního oddílu.</p>`,
    }),
  });
  const currentPart = parseSbirkaSection({
    postId: "202",
    html: sbirkaReportHtml({
      obsah,
      sectionHtml: `<p>2. Další položka</p><p>Obsah druhého oddílu.</p>`,
    }),
  });

  for (const pair of [
    [legacyPart, currentPart],
    [currentPart, legacyPart],
  ] as const) {
    const composed = compose(pair).unwrap(
      "Expected legacy and current OBSAH parts to compose",
    );
    expect(composed.payload.text).toContain("Obsah prvního oddílu.");
    expect(composed.payload.text).toContain("Obsah druhého oddílu.");
    expect(
      composed.contextLayouts.map(({ representation }) => representation),
    ).toEqual(["displayed", "alternate-wrapping"]);
  }
});

test("multi-block printed lists compose with wrapped and single-block list variants", () => {
  const makeMultiBlockList = (
    postId: string,
    sectionNumber: number,
    prefixLines: readonly string[],
  ): LoadedCollectionPublication => ({
    publication: publication(postId, {
      extent: "section",
      sectionNumber,
      firstBlock: prefixLines.length,
      afterLastBlock: prefixLines.length + 1,
      collectionLabel: "Printed collection label",
      legalSentence: `Actual headnote ${sectionNumber}`,
      keywords: [`Keyword ${sectionNumber}`],
    }),
    payload: body(
      [...prefixLines, `Section ${sectionNumber}`, "Common closing"],
      postId,
    ),
  });

  const singleBlock = withOpening(section(1), listOpening);
  const splitUnwrapped = makeMultiBlockList("post-2", 2, [
    "1. A long item",
    "2. Next item",
  ]);
  const splitWrapped = makeMultiBlockList("post-3", 3, [
    "1. A",
    "long item",
    "2. Next item",
  ]);

  const composed = compose([splitWrapped, singleBlock, splitUnwrapped]).unwrap(
    "Expected single-block and split-block printed lists to compose",
  );
  expect(composed.payload.text).toContain("Section 1");
  expect(composed.payload.text).toContain("Section 2");
  expect(composed.payload.text).toContain("Section 3");
  expect(
    composed.contextLayouts.map(({ representation }) => representation),
  ).toEqual(["displayed", "alternate-wrapping", "alternate-wrapping"]);
});

test("word, mark, non-list, and body-prose differences stay common-context-conflict", () => {
  const baseObsah =
    "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. Dlouhá položka<br>2. Další položka<br>III. Závěr";
  const base = parseSbirkaSection({
    postId: "301",
    html: sbirkaReportHtml({
      obsah: baseObsah,
      intro: `<p>První věta.</p><p>Druhá věta.</p>`,
      sectionHtml: `<p>1. Dlouhá položka</p><p>Obsah prvního oddílu.</p>`,
    }),
  });

  const conflicts = [
    // Different word in OBSAH
    parseSbirkaSection({
      postId: "302",
      html: sbirkaReportHtml({
        obsah: baseObsah.replace("Dlouhá", "Jiná"),
        intro: `<p>První věta.</p><p>Druhá věta.</p>`,
        sectionHtml: `<p>2. Další položka</p><p>Obsah druhého oddílu.</p>`,
      }),
    }),
    // Different inline formatting in OBSAH
    parseSbirkaSection({
      postId: "303",
      html: sbirkaReportHtml({
        obsah: baseObsah.replace(
          "1. Dlouhá položka",
          "<strong>1. Dlouhá položka</strong>",
        ),
        intro: `<p>První věta.</p><p>Druhá věta.</p>`,
        sectionHtml: `<p>2. Další položka</p><p>Obsah druhého oddílu.</p>`,
      }),
    }),
    // Different paragraph cutting in Chapter I prose between I. ÚVOD and II. ROZHODNUTÍ
    parseSbirkaSection({
      postId: "304",
      html: sbirkaReportHtml({
        obsah: baseObsah,
        intro: `<p>První věta. Druhá věta.</p>`,
        sectionHtml: `<p>2. Další položka</p><p>Obsah druhého oddílu.</p>`,
      }),
    }),
  ];

  for (const conflicting of conflicts) {
    const result = compose([base, conflicting]);
    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return panic("Expected common-context-conflict");
    }
    expect(result.error.reason).toBe("common-context-conflict");
  }

  // Non-list blocks split vs merged remain conflicts, including prose after a list.
  const makePrefixed = (
    postId: string,
    sectionNumber: number,
    prefixLines: readonly string[],
  ): LoadedCollectionPublication => ({
    publication: publication(postId, {
      extent: "section",
      sectionNumber,
      firstBlock: prefixLines.length,
      afterLastBlock: prefixLines.length + 1,
      collectionLabel: "Printed collection label",
      legalSentence: null,
      keywords: [],
    }),
    payload: body(
      [...prefixLines, `Section ${sectionNumber}`, "Common closing"],
      postId,
    ),
  });

  for (const [left, right] of [
    [["First", "Next"], ["First Next"]],
    [
      ["1. A", "2. B", "First", "Next"],
      ["1. A", "2. B", "First Next"],
    ],
  ] as const) {
    const result = compose([
      makePrefixed("p1", 1, left),
      makePrefixed("p2", 2, right),
    ]);
    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return panic("Expected non-list block split conflict");
    }
    expect(result.error.reason).toBe("common-context-conflict");
  }
  return undefined;
});

test("single-line OBSAH beside line-broken OBSAH composes when chapter I opens with a numbered item", () => {
  const multiline = parseSbirkaSection({
    postId: "401",
    legacyRead: true,
    html: sbirkaReportHtml({
      obsah: "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr",
      intro: `<p>1. bod</p>`,
      sectionHtml: `<p>1. Část 1</p><p>Text 1.</p>`,
      closing: `<p>Konec.</p>`,
    }),
  });
  const singleLine = parseSbirkaSection({
    postId: "402",
    legacyRead: true,
    html: sbirkaReportHtml({
      obsah: "OBSAH I. Úvod II. Rozhodnutí III. Závěr",
      intro: `<p>1. bod</p>`,
      sectionHtml: `<p>2. Část 2</p><p>Text 2.</p>`,
      closing: `<p>Konec.</p>`,
    }),
  });
  const currentSplit = parseSbirkaSection({
    postId: "403",
    html: sbirkaReportHtml({
      obsah: "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr",
      intro: `<p>1. bod</p>`,
      sectionHtml: `<p>3. Část 3</p><p>Text 3.</p>`,
      closing: `<p>Konec.</p>`,
    }),
  });

  for (const pair of [
    [multiline, singleLine],
    [singleLine, multiline],
    [singleLine, currentSplit],
    [currentSplit, singleLine],
  ] as const) {
    const composed = compose(pair).unwrap(
      "Expected single-line and line-broken OBSAH posts to compose",
    );
    expect(composed.payload.text).toContain("1. bod");
    expect(
      composed.contextLayouts.map(({ representation }) => representation),
    ).toEqual(["displayed", "alternate-wrapping"]);
  }
});

test.each([
  {
    name: "two-line paragraph split at <br>",
    chapterOne: `<p>I. ÚVOD</p>`,
    intro: `<p>Konec zprávy.<br>Druhý řádek.</p>`,
    closing: `<p>Společný závěr.</p>`,
  },
  {
    name: "sentence followed by <br>-separated list",
    chapterOne: `<p>I. ÚVOD</p>`,
    intro: `<p>Soud zjistil toto:<br>1. a<br>2. b</p>`,
    closing: `<p>Společný závěr.</p>`,
  },
  {
    name: "sentence followed by <br>-separated numbered paragraphs",
    chapterOne: `<p>I. ÚVOD</p>`,
    intro: `<p>Soud zjistil toto:<br>1. První věta o skutkovém stavu.<br>2. Druhá věta o skutkovém stavu.<br>3. Třetí věta o skutkovém stavu.<br>4. Čtvrtá věta o skutkovém stavu.</p>`,
    closing: `<p>Společný závěr.</p>`,
  },
  {
    name: "roman chapter heading split across <br>",
    chapterOne: `<p>I.<br>ÚVOD</p>`,
    intro: `<p>Úvodní odstavec.</p>`,
    closing: `<p>Společný závěr.</p>`,
  },
  {
    name: "standalone Z odůvodnění: line",
    chapterOne: `<p>I. ÚVOD</p>`,
    intro: `<p>Z odůvodnění:</p><p>Úvodní odstavec.</p>`,
    closing: `<p>Společný závěr.</p>`,
  },
  {
    name: "HTML table in shared context",
    chapterOne: `<p>I. ÚVOD</p>`,
    intro: `<table><tr><th>Sloupec 1</th><th>Sloupec 2</th></tr><tr><td><strong>A</strong></td><td>B<br>C</td></tr></table>`,
    closing: `<p>Společný závěr.</p>`,
  },
  {
    name: "link to a foreign host",
    chapterOne: `<p>I. ÚVOD</p>`,
    intro: `<p>Viz <a href="https://example.com/ref/1">nález</a> a <a href="https://sbirka.nsoud.cz/sbirka/5/">č. 5</a>.</p>`,
    closing: `<p>Konec zprávy.<br>Druhý řádek.</p>`,
  },
])(
  "legacy v6 part composes beside current v7 part for $name in both orders",
  ({ chapterOne, intro, closing }) => {
    const obsah =
      "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První oddíl<br>2. Druhý oddíl<br>III. Závěr";
    const html1 = sbirkaReportHtml({
      obsah,
      chapterOne,
      intro,
      sectionHtml: `<p>1. První oddíl</p><p>Text prvního oddílu.</p>`,
      closing,
    });
    const html2 = sbirkaReportHtml({
      obsah,
      chapterOne,
      intro,
      sectionHtml: `<p>2. Druhý oddíl</p><p>Text druhého oddílu.</p>`,
      closing,
    });

    // Baseline: v6+v6 and v7+v7 both compose.
    const v6A = parseSbirkaSection({
      postId: "501",
      html: html1,
      legacyRead: true,
    });
    const v6B = parseSbirkaSection({
      postId: "502",
      html: html2,
      legacyRead: true,
    });
    const v7A = parseSbirkaSection({ postId: "503", html: html1 });
    const v7B = parseSbirkaSection({ postId: "504", html: html2 });
    expect(Result.isOk(compose([v6A, v6B]))).toBe(true);
    expect(Result.isOk(compose([v7A, v7B]))).toBe(true);

    // Mixed: v6+v7 and v7+v6 both compose and preserve both representations.
    for (const pair of [
      [v6A, v7B],
      [v7A, v6B],
      [v7B, v6A],
    ] as const) {
      const composed = compose(pair).unwrap(
        "Expected mixed v6/v7 pair to compose",
      );
      expect(composed.payload.text).toContain("Text prvního oddílu.");
      expect(composed.payload.text).toContain("Text druhého oddílu.");
      expect(
        composed.contextLayouts.map(({ representation }) => representation),
      ).toEqual(["displayed", "alternate-wrapping"]);
    }
  },
);

test("mixed v6/v7 context still rejects word, mark, own-host link, and competing foreign link differences", () => {
  const obsah =
    "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První oddíl<br>2. Druhý oddíl<br>III. Závěr";
  const cases: readonly [
    LoadedCollectionPublication,
    LoadedCollectionPublication,
  ][] = [
    // Different word inside <br> block
    [
      parseSbirkaSection({
        postId: "601",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Konec zprávy.<br>Druhý řádek.</p>`,
          sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
        }),
      }),
      parseSbirkaSection({
        postId: "602",
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Konec zprávy.<br>Jiný řádek.</p>`,
          sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
        }),
      }),
    ],
    // Different word in table cell
    [
      parseSbirkaSection({
        postId: "603",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<table><tr><td>A</td><td>B</td></tr></table>`,
          sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
        }),
      }),
      parseSbirkaSection({
        postId: "604",
        html: sbirkaReportHtml({
          obsah,
          intro: `<table><tr><td>A</td><td>C</td></tr></table>`,
          sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
        }),
      }),
    ],
    // Missing own-host link stays a conflict
    [
      parseSbirkaSection({
        postId: "605",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Viz <a href="https://sbirka.nsoud.cz/sbirka/5/">č. 5</a>.</p>`,
          sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
        }),
      }),
      parseSbirkaSection({
        postId: "606",
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Viz č. 5.</p>`,
          sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
        }),
      }),
    ],
    // Two posts with two different foreign hrefs stay a conflict
    [
      parseSbirkaSection({
        postId: "607",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Viz <a href="https://example.com/first">nález</a>.</p>`,
          sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
        }),
      }),
      parseSbirkaSection({
        postId: "608",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Viz <a href="https://example.com/second">nález</a>.</p>`,
          sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
        }),
      }),
    ],
    // Formatting mark difference inside foreign link stays a conflict
    [
      parseSbirkaSection({
        postId: "609",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Viz <a href="https://example.com/ref/1"><strong>nález</strong></a>.</p>`,
          sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
        }),
      }),
      parseSbirkaSection({
        postId: "610",
        html: sbirkaReportHtml({
          obsah,
          intro: `<p>Viz nález.</p>`,
          sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
        }),
      }),
    ],
    // Table caption dropped in v6 has different words from v7 -> conflict (words are never loosened)
    [
      parseSbirkaSection({
        postId: "611",
        legacyRead: true,
        html: sbirkaReportHtml({
          obsah,
          intro: `<table><caption>Tabulka 1</caption><tr><td>A</td></tr></table>`,
          sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
        }),
      }),
      parseSbirkaSection({
        postId: "612",
        html: sbirkaReportHtml({
          obsah,
          intro: `<table><caption>Tabulka 1</caption><tr><td>A</td></tr></table>`,
          sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
        }),
      }),
    ],
  ];

  for (const pair of cases) {
    const result = compose(pair);
    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return panic("Expected strict conflict on mixed v6/v7 difference");
    }
    expect(result.error.reason).toBe("common-context-conflict");
  }

  // Three posts: one v7 (stripped) with two v6 posts carrying conflicting foreign hrefs stays a conflict.
  const v7Stripped = parseSbirkaSection({
    postId: "613",
    html: sbirkaReportHtml({
      obsah,
      intro: `<p>Viz <a href="https://example.com/first">nález</a>.</p>`,
      sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
    }),
  });
  const v6ForeignA = parseSbirkaSection({
    postId: "614",
    legacyRead: true,
    html: sbirkaReportHtml({
      obsah,
      intro: `<p>Viz <a href="https://example.com/first">nález</a>.</p>`,
      sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
    }),
  });
  const v6ForeignB = parseSbirkaSection({
    postId: "615",
    legacyRead: true,
    html: sbirkaReportHtml({
      obsah,
      intro: `<p>Viz <a href="https://example.com/second">nález</a>.</p>`,
      sectionHtml: `<p>3. Třetí oddíl</p><p>Text 3.</p>`,
    }),
  });
  const threeWay = compose([v7Stripped, v6ForeignA, v6ForeignB]);
  expect(Result.isError(threeWay)).toBe(true);
  if (Result.isOk(threeWay)) {
    return panic("Expected three-way competing foreign link conflict");
  }
  expect(threeWay.error.reason).toBe("common-context-conflict");
  return undefined;
});

test.each([
  {
    name: "numbered list (last item wrapped in intro)",
    introA: `<p>1. první věc<br>2. druhá věc</p>`,
    introB: `<p>1. první věc<br>2. druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "numbered list (last item wrapped in closing)",
    introA: `<p>Úvodní odstavec.</p>`,
    introB: `<p>Úvodní odstavec.</p>`,
    closingA: `<p>1. první věc<br>2. druhá věc</p>`,
    closingB: `<p>1. první věc<br>2. druhá<br>věc</p>`,
  },
  {
    name: "numbered list (last item wrapped in one post, followed by shared prose)",
    introA: `<p>1. první věc<br>2. druhá věc</p><p>Další odstavec.</p>`,
    introB: `<p>1. první věc<br>2. druhá<br>věc</p><p>Další odstavec.</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "numbered list (last item wrapped at different breaks on both posts)",
    introA: `<p>1. první věc<br>2. druhá dlouhá<br>věc</p><p>Další odstavec.</p>`,
    introB: `<p>1. první věc<br>2. druhá<br>dlouhá věc</p><p>Další odstavec.</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "numbered list (last item wrapped across three lines with inline bold)",
    introA: `<p>1. první věc<br><strong>2. druhá dlouhá věc</strong></p>`,
    introB: `<p>1. první věc<br><strong>2. druhá<br>dlouhá<br>věc</strong></p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "single-line numbered list beside wrapped-last-item multi-line list",
    introA: `<p>1. první věc 2. druhá věc</p>`,
    introB: `<p>1. první věc<br>2. druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "single-line intro and list beside multi-line intro and wrapped list",
    introA: `<p>Soud zjistil toto: 1. první věc 2. druhá věc</p>`,
    introB: `<p>Soud zjistil toto:<br>1. první věc<br>2. druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "uppercase lettered list with wrapped last item",
    introA: `<p>A) první věc<br>B) druhá věc</p>`,
    introB: `<p>A) první věc<br>B) druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "lowercase lettered list with wrapped last item",
    introA: `<p>a) první věc<br>b) druhá věc</p>`,
    introB: `<p>a) první věc<br>b) druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "bulleted list with wrapped last item",
    introA: `<p>• první věc<br>• druhá věc</p>`,
    introB: `<p>• první věc<br>• druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "non-chapter Roman list with wrapped last item",
    introA: `<p>I. první věc<br>II. druhá věc</p>`,
    introB: `<p>I. první věc<br>II. druhá<br>věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
  {
    name: "bare list markers on both posts with wrapped first and last items",
    introA: `<p>1)<br>první věc<br>2) druhá věc<br>3) třetí věc<br>4)<br>čtvrtá dlouhá věc</p>`,
    introB: `<p>1)<br>první<br>věc<br>2) druhá věc<br>3) třetí věc<br>4)<br>čtvrtá<br>dlouhá věc</p>`,
    closingA: `<p>Společný závěr.</p>`,
    closingB: `<p>Společný závěr.</p>`,
  },
])(
  "shared list composes across v6/v7 and re-reads for $name",
  ({ introA, introB, closingA, closingB }) => {
    const obsah =
      "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První oddíl<br>2. Druhý oddíl<br>III. Závěr";
    const html1 = sbirkaReportHtml({
      obsah,
      intro: introA,
      sectionHtml: `<p>1. První oddíl</p><p>Text prvního oddílu.</p>`,
      closing: closingA,
    });
    const html2 = sbirkaReportHtml({
      obsah,
      intro: introB,
      sectionHtml: `<p>2. Druhý oddíl</p><p>Text druhého oddílu.</p>`,
      closing: closingB,
    });
    const v6A = parseSbirkaSection({
      postId: "701",
      html: html1,
      legacyRead: true,
    });
    const v6B = parseSbirkaSection({
      postId: "702",
      html: html2,
      legacyRead: true,
    });
    const v7A = parseSbirkaSection({ postId: "703", html: html1 });
    const v7B = parseSbirkaSection({ postId: "704", html: html2 });

    for (const pair of [
      [v6A, v6B],
      [v6A, v7B],
      [v7A, v6B],
      [v7A, v7B],
      [v7B, v7A],
    ] as const) {
      const composed = compose(pair).unwrap(
        `Expected wrapped list (${pair.map((p) => p.publication.sourceDocumentId).join("+")}) to compose`,
      );
      expect(composed.payload.text).toContain("Text prvního oddílu.");
      expect(composed.payload.text).toContain("Text druhého oddílu.");
    }
  },
);

test("wrapped final OBSAH item composes before a centred bold chapter heading", () => {
  const chapterOne = `<p style="text-align: center"><strong>I. ÚVOD</strong></p>`;
  const html1 = sbirkaReportHtml({
    obsah: "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr a doporučení",
    chapterOne,
    sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
  }).replace("<p>III. ZÁVĚR</p>", "<p>III. ZÁVĚR A DOPORUČENÍ</p>");
  const html2 = sbirkaReportHtml({
    obsah: "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr a<br>doporučení",
    chapterOne,
    sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
  }).replace("<p>III. ZÁVĚR</p>", "<p>III. ZÁVĚR A DOPORUČENÍ</p>");

  const v6A = parseSbirkaSection({
    postId: "711",
    html: html1,
    legacyRead: true,
  });
  const v6B = parseSbirkaSection({
    postId: "712",
    html: html2,
    legacyRead: true,
  });
  const v7A = parseSbirkaSection({ postId: "713", html: html1 });
  const v7B = parseSbirkaSection({ postId: "714", html: html2 });
  for (const pair of [
    [v6A, v6B],
    [v6A, v7B],
    [v7A, v6B],
    [v7A, v7B],
  ] as const) {
    const composed = compose(pair).unwrap();
    expect(composed.payload.text).toContain("Text 1.");
    expect(composed.payload.text).toContain("Text 2.");
  }
});

test("wrapped last list item stays strict on single-item lists, word/mark edits, and surrounding prose splits", () => {
  const obsah =
    "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První oddíl<br>2. Druhý oddíl<br>III. Závěr";
  const conflictPairs: readonly [string, string][] = [
    // Single-item list cannot unwrap across blocks (same as main).
    [`<p>1. první věc</p>`, `<p>1. první<br>věc</p>`],
    // Word change inside wrapped last item stays conflict.
    [
      `<p>1. první věc<br>2. druhá věc</p>`,
      `<p>1. první věc<br>2. druhá<br>jiná</p>`,
    ],
    // Formatting change inside wrapped last item stays conflict.
    [
      `<p>1. první věc<br>2. druhá věc</p>`,
      `<p>1. první věc<br><strong>2. druhá</strong><br>věc</p>`,
    ],
    // Different prose paragraph cutting right after a wrapped list stays conflict.
    [
      `<p>1. první věc<br>2. druhá věc</p><p>První věta. Druhá věta.</p>`,
      `<p>1. první věc<br>2. druhá<br>věc</p><p>První věta.</p><p>Druhá věta.</p>`,
    ],
    // Different prose paragraph cutting right before a list stays conflict.
    [
      `<p>První věta. Druhá věta.</p><p>1. první věc<br>2. druhá věc</p>`,
      `<p>První věta.</p><p>Druhá věta.</p><p>1. první věc<br>2. druhá věc</p>`,
    ],
    // Mismatched bare list markers terminate cleanly as a conflict.
    [
      `<p>1)<br>první věc<br>2) druhá věc<br>3) třetí věc</p>`,
      `<p>9)<br>první věc<br>2) druhá věc<br>3) třetí věc</p>`,
    ],
  ];

  for (const [index, [introA, introB]] of conflictPairs.entries()) {
    const a = parseSbirkaSection({
      postId: `720-${index}`,
      html: sbirkaReportHtml({
        obsah,
        intro: introA,
        sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
      }),
    });
    const b = parseSbirkaSection({
      postId: `730-${index}`,
      html: sbirkaReportHtml({
        obsah,
        intro: introB,
        sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
      }),
    });
    const result = compose([a, b]);
    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return panic(`Expected conflict on case ${index}`);
    }
    expect(result.error.reason).toBe("common-context-conflict");
  }
  return undefined;
});

test.each([3, 22])(
  "multi-post collection decision with %i sections composes across all-old, single re-reads, and 220 random old/new mixtures",
  (partCount) => {
    const obsahLines = [
      "OBSAH",
      "I. Úvod",
      "II. Rozhodnutí",
      ...Array.from(
        { length: partCount },
        (_, index) => `${index + 1}. Oddíl číslo ${index + 1}`,
      ),
      "III. Závěr",
    ];
    const buildParts = (legacyFlags: readonly boolean[]) =>
      Array.from({ length: partCount }, (_, index) => {
        const ordinal = index + 1;
        // Vary wrapping in OBSAH and shared lists across parts as real posts do.
        const obsah =
          ordinal % 3 === 0
            ? obsahLines
                .map((line) => (line === "III. Závěr" ? "III.<br>Závěr" : line))
                .join("<br>")
            : obsahLines.join("<br>");
        const intro =
          ordinal % 2 === 0
            ? `<p>Společný úvod se seznamem:</p><p>1. první věc<br>2. druhá<br>věc</p><p>Viz <a href="https://example.com/ref/1">nález</a>.</p>`
            : `<p>Společný úvod se seznamem:</p><p>1. první věc<br>2. druhá věc</p><p>Viz <a href="https://example.com/ref/1">nález</a>.</p>`;
        const closing =
          ordinal % 4 === 0
            ? `<p>1. závěrečný bod<br>2. poslední<br>bod</p>`
            : `<p>1. závěrečný bod<br>2. poslední bod</p>`;
        return parseSbirkaSection({
          postId: `multi-${partCount}-${ordinal}`,
          legacyRead: legacyFlags[index] === true,
          html: sbirkaReportHtml({
            obsah,
            chapterOne: `<p>I. ÚVOD</p>`,
            intro,
            sectionHtml: [
              `<p>${ordinal}. Oddíl číslo ${ordinal}</p>`,
              ...Array.from(
                { length: 1 + (ordinal % 4) },
                (_paragraph, pIndex) =>
                  `<p>Odstavec ${pIndex + 1} oddílu ${ordinal}.</p>`,
              ),
            ].join(""),
            closing,
          }),
        });
      });

    const allOld = buildParts(Array.from({ length: partCount }, () => true));
    const allNew = buildParts(Array.from({ length: partCount }, () => false));

    const assertComposes = (parts: readonly LoadedCollectionPublication[]) => {
      const composed = compose(parts).unwrap();
      expect(composed.plan.publications).toHaveLength(partCount);
      expect(composed.payload.text).toContain("Odstavec 1 oddílu 1.");
      expect(composed.payload.text).toContain(
        `Odstavec 1 oddílu ${partCount}.`,
      );
    };

    // Deploy alone (all old), all re-read (all new), and every single-part re-read.
    assertComposes(allOld);
    assertComposes(allNew);
    for (let index = 0; index < partCount; index += 1) {
      const singleReread = allOld.map((part, i) =>
        i === index ? (allNew[i] ?? part) : part,
      );
      assertComposes(singleReread);
    }

    // 220 deterministic random old/new mixtures (plus all 2^3 mixtures for 3 parts).
    let state = 20_270_101 + partCount * 97;
    const nextBit = () => {
      state = (state * 48_271) % 2_147_483_647;
      return state % 2 === 1;
    };
    const mixtures: boolean[][] =
      partCount === 3
        ? Array.from({ length: 8 }, (_, mask) => [
            mask % 2 === 1,
            Math.floor(mask / 2) % 2 === 1,
            Math.floor(mask / 4) % 2 === 1,
          ])
        : [];
    while (mixtures.length < 220) {
      mixtures.push(Array.from({ length: partCount }, () => nextBit()));
    }
    for (const flags of mixtures) {
      const mixed = flags.map((isOld, i) =>
        isOld
          ? (allOld[i] ?? panic("Missing old part"))
          : (allNew[i] ?? panic("Missing new part")),
      );
      assertComposes(mixed);
    }

    // Mutating a single word in one part's shared context still fails closed.
    const mutated = parseSbirkaSection({
      postId: `multi-${partCount}-mutated`,
      html: sbirkaReportHtml({
        obsah: obsahLines.join("<br>"),
        intro: `<p>Společný úvod se seznamem:</p><p>1. první věc<br>2. jiná<br>věc</p><p>Viz <a href="https://example.com/ref/1">nález</a>.</p>`,
        sectionHtml: `<p>${partCount}. Oddíl číslo ${partCount}</p><p>Odstavec 1 oddílu ${partCount}.</p>`,
        closing: `<p>1. závěrečný bod<br>2. poslední bod</p>`,
      }),
    });
    const failed = compose([...allNew.slice(0, -1), mutated]);
    expect(Result.isError(failed)).toBe(true);
    if (Result.isOk(failed)) {
      return panic("Expected word mutation in multi-part context to conflict");
    }
    expect(failed.error.reason).toBe("common-context-conflict");
    return undefined;
  },
);
