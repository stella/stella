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
  intro = `<p>Úvodní odstavec.</p>`,
  sectionHtml,
}: {
  obsah: string;
  intro?: string;
  sectionHtml: string;
}) =>
  [
    `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>`,
    `<p>Č. 5</p>`,
    `<p>${obsah}</p>`,
    `<p>I. ÚVOD</p>`,
    intro,
    `<p>II. ROZHODNUTÍ</p>`,
    sectionHtml,
    `<p>III. ZÁVĚR</p>`,
    `<p>Společný závěr.</p>`,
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
