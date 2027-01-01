import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  parseCzNsSbirkaText as uncheckedParseCzNsSbirkaText,
  readCzNsSbirkaPage,
} from "@stll/case-law-parsers/cz-ns-sbirka";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";
import type {
  Block,
  Inline,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { hasUsableAst, plainTextOf } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import type { CollectionDocumentPart } from "@/api/lib/legal-search/collection-document-part";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import { czNsSbirkaRecordedPage } from "@/api/tests/helpers/case-law-enrolled-fixtures";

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

const paragraph = (text: string, id: string): Block => ({
  type: "paragraph",
  id,
  anchorId: id,
  plainText: text,
  inlines: [{ type: "text", text }],
});

const publication = (
  sourceDocumentId: string,
  documentPart: CollectionDocumentPart,
  overrides?: Partial<
    Pick<CollectionPublication, "retrievedAt" | "parserVersion">
  >,
): CollectionPublication => ({
  source: {
    id: "018f39de-0001-7000-8000-000000000001",
    adapterKey: "at-vwgh",
    name: "Austrian collection fixture",
    allowsDerivedAi: true,
  },
  sourceDocumentId,
  sourceUrl: `https://example.test/collection/${sourceDocumentId}`,
  retrievedAt: "2026-01-01T12:00:00.000Z",
  ...overrides,
  documentPart,
});

const body = (texts: readonly string[], postId: string): CorpusPayload => {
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
  };
};

const bodyBlocks = (
  blocks: readonly Block[],
  postId: string,
  statutes: readonly string[] = ["Actual statute"],
): CorpusPayload => ({
  text: blocks.map(({ plainText }) => plainText).join("\n\n"),
  sections: [],
  ast: {
    version: 1,
    source: {
      system: "at-vwgh",
      documentId: postId,
      webUrl: `https://example.test/collection/${postId}`,
      printUrl: "",
    },
    metadata: { ...identity, keywords: [], statutes: [...statutes] },
    blocks: [...blocks],
  },
});

const section = (
  sectionNumber: number,
  text = `Section ${sectionNumber}`,
  postId = `post-${sectionNumber}`,
  overrides?: Partial<
    Pick<CollectionPublication, "retrievedAt" | "parserVersion">
  >,
): LoadedCollectionPublication => ({
  publication: publication(
    postId,
    {
      extent: "section",
      sectionNumber,
      firstBlock: 1,
      afterLastBlock: 2,
      collectionLabel: "Printed collection label",
      legalSentence: `Actual headnote ${sectionNumber}`,
      keywords: [`Keyword ${sectionNumber}`],
    },
    overrides,
  ),
  payload: body(["Common opening", text, "Common closing"], postId),
});

const compose = (publications: readonly LoadedCollectionPublication[]) =>
  composeCollectionDocument({
    decisionId: "fixture-decision",
    identity,
    publications,
  });

const withOpening = (
  part: LoadedCollectionPublication,
  inlines: Inline[],
  role?: ParagraphRole,
): LoadedCollectionPublication => {
  const ast = part.payload.ast;
  if (!hasUsableAst(ast)) {
    return panic("Expected usable AST");
  }
  return {
    publication: part.publication,
    payload: {
      ...part.payload,
      ast: {
        ...ast,
        blocks: ast.blocks.map((block, index) =>
          index === 0 && block.type === "paragraph"
            ? { ...block, role, inlines, plainText: plainTextOf(inlines) }
            : block,
        ),
      },
    },
  };
};

const withSectionBlocks = (
  part: LoadedCollectionPublication,
  prefix: readonly Block[],
  sectionBlocks: readonly Block[],
  suffix: readonly Block[],
  statutes?: readonly string[],
): LoadedCollectionPublication => {
  if (part.publication.documentPart.extent !== "section") {
    return panic("Expected section publication");
  }
  const all = [...prefix, ...sectionBlocks, ...suffix];
  return {
    publication: {
      ...part.publication,
      documentPart: {
        ...part.publication.documentPart,
        firstBlock: prefix.length,
        afterLastBlock: prefix.length + sectionBlocks.length,
      },
    },
    payload: bodyBlocks(
      all,
      part.publication.sourceDocumentId ?? "post",
      statutes,
    ),
  };
};

const listOpening = [
  { type: "text", text: "1. A long item" },
  { type: "line-break" },
  { type: "text", text: "2. Next item" },
] satisfies Inline[];

test("a complete retained edition can consist solely of blocks with a late caption", () => {
  const { ast } = body(["Judgment", "Publisher caption"], "4912");
  if (!hasUsableAst(ast)) {
    return panic("Expected usable AST");
  }
  const payload: CorpusPayload = {
    text: null,
    sections: null,
    ast: {
      ...ast,
      blocks: ast.blocks.map((block, index) =>
        index === 1 && block.type === "paragraph"
          ? { ...block, role: "apparatus" as const }
          : block,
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
  return undefined;
});

test("a retained collection keeps the caption following its numbered section", () => {
  const part = section(1);
  const { ast } = part.payload;
  if (!hasUsableAst(ast)) {
    return panic("Expected usable AST");
  }
  const result = compose([
    {
      publication: part.publication,
      payload: {
        ...part.payload,
        ast: {
          ...ast,
          blocks: ast.blocks.map((block, index) =>
            index === 2 && block.type === "paragraph"
              ? { ...block, role: "apparatus" }
              : block,
          ),
        },
      },
    },
  ]).unwrap();
  expect(result.payload.ast?.blocks.at(-1)).toMatchObject({
    role: "apparatus",
    plainText: "Common closing",
  });
  return undefined;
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
  expect(
    hasUsableAst(second.payload.ast)
      ? second.payload.ast.blocks.at(0)?.plainText
      : undefined,
  ).toBe("1. A\nlong item\n2. Next item");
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
  retrievedAt = "2026-01-01T12:00:00.000Z",
  parserVersion,
}: {
  postId: string;
  html: string;
  legacyRead?: boolean | undefined;
  retrievedAt?: string | null | undefined;
  parserVersion?: number | null | undefined;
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
      retrievedAt,
      ...(parserVersion === undefined ? {} : { parserVersion }),
      documentPart: {
        extent: "section",
        sectionNumber: edition.sectionPart.sectionNumber,
        firstBlock: edition.sectionPart.firstBlock,
        afterLastBlock: edition.sectionPart.afterLastBlock,
        collectionLabel: edition.sectionPart.collectionLabel,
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
  pre = "",
  obsah,
  chapterOne = `<p>I. ÚVOD</p>`,
  intro = `<p>Úvodní odstavec.</p>`,
  sectionHtml,
  closing = `<p>Společný závěr.</p>`,
}: {
  pre?: string;
  obsah: string;
  chapterOne?: string;
  intro?: string;
  sectionHtml: string;
  closing?: string;
}) =>
  [
    `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>`,
    `<p>Č. 5</p>`,
    pre,
    `<p>${obsah}</p>`,
    chapterOne,
    intro,
    `<p>II. ROZHODNUTÍ</p>`,
    sectionHtml,
    `<p>III. ZÁVĚR</p>`,
    closing,
  ].join("");

const recordedBodyParts = (postId: "10001" | "14098") => {
  const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
  if (page.textHtml === undefined) {
    return panic(`Expected recorded textHtml for ${postId}`);
  }
  const $ = load(`<body>${page.textHtml}</body>`);
  $("body").children(".detail-section__table-heading").remove();
  const children = $("body")
    .contents()
    .toArray()
    .map((node) => $.html(node));
  const half = Math.floor(children.length / 2);
  return {
    intro: children.slice(0, half).join(""),
    closing: children.slice(half).join(""),
  };
};

test.each([
  { recordedId: "10001" as const, partCount: 3 },
  { recordedId: "10001" as const, partCount: 22 },
  { recordedId: "14098" as const, partCount: 3 },
  { recordedId: "14098" as const, partCount: 22 },
])(
  "B1: recorded page $recordedId with em-wrapped paragraphs composes across $partCount parts in deploy-alone, every single re-read, and mixtures",
  ({ recordedId, partCount }) => {
    const { intro, closing } = recordedBodyParts(recordedId);
    const titles = Array.from(
      { length: partCount },
      (_, i) => `Oddíl číslo ${"abcdefghijklmnopqrstuvwxyz".charAt(i)}`,
    );
    const obsah = [
      "OBSAH",
      "I. Úvod",
      "II. Rozhodnutí",
      ...titles.map((title, i) => `${i + 1}. ${title}`),
      "III. Závěr",
    ].join("<br>");
    const makeParts = (legacyRead: boolean) =>
      titles.map((title, i) =>
        parseSbirkaSection({
          postId: `b1-${recordedId}-${partCount}-${i + 1}`,
          legacyRead,
          retrievedAt: legacyRead
            ? "2026-01-01T12:00:00.000Z"
            : "2027-01-01T12:00:00.000Z",
          parserVersion: legacyRead ? 6 : 7,
          html: sbirkaReportHtml({
            obsah,
            intro,
            sectionHtml: `<p>${i + 1}. ${title}</p><p>Text oddílu ${i + 1}.</p>`,
            closing,
          }),
        }),
      );
    const allOld = makeParts(true);
    const allNew = makeParts(false);

    // Deploy alone and full re-read.
    expect(Result.isOk(compose(allOld))).toBe(true);
    expect(Result.isOk(compose(allNew))).toBe(true);

    // Every single-part re-read.
    for (let i = 0; i < partCount; i += 1) {
      const single = allOld.map((part, j) =>
        i === j ? (allNew[j] ?? part) : part,
      );
      const composed = compose(single).unwrap(
        `Expected single re-read ${i + 1}/${partCount} on ${recordedId} to compose`,
      );
      expect(composed.payload.text).toContain(`Text oddílu ${i + 1}.`);
    }

    // Deterministic old/new mixtures (all 2^3 for 3 parts, 40 deterministic mixtures for 22 parts).
    let state = 20_270_101 + partCount * 31 + Number(recordedId);
    const nextBit = () => {
      state = (state * 48_271) % 2_147_483_647;
      return state % 2 === 1;
    };
    const count = partCount === 3 ? 8 : 40;
    for (let k = 0; k < count; k += 1) {
      const mixed = allOld.map((part, j) =>
        (partCount === 3 ? Math.floor(k / 2 ** j) % 2 === 1 : nextBit())
          ? (allNew[j] ?? part)
          : part,
      );
      const composed = compose(mixed).unwrap(
        `Expected mixture ${k} on ${recordedId} (${partCount} parts) to compose`,
      );
      expect(composed.plan.publications).toHaveLength(partCount);
    }
  },
);

test.each([
  { name: "<br> paragraph", bodyHtml: `<p>Věta prvá.<br>Věta druhá.</p>` },
  { name: "list", bodyHtml: `<p>1) jedna<br>2) dvě</p>` },
  {
    name: "table",
    bodyHtml: `<table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>`,
  },
  {
    name: "foreign link",
    bodyHtml: `<p>Viz <a href="https://example.com/ref">nález</a>.</p>`,
  },
  { name: "reasons heading", bodyHtml: `<p>Z odůvodnění:</p><p>Text.</p>` },
  {
    name: "em-wrapped paragraphs",
    bodyHtml: `<em>\n<p>První věta.</p>\n<p>Druhá věta.</p>\n</em>`,
  },
])(
  "B2: two posts with the same printed section number compose across old/new for $name and conflict on word change",
  ({ bodyHtml }) => {
    const obsah =
      "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První oddíl<br>III. Závěr";
    const html = sbirkaReportHtml({
      obsah,
      sectionHtml: `<p>1. První oddíl</p>${bodyHtml}`,
    });
    const oldA = parseSbirkaSection({
      postId: "b2-1",
      html,
      legacyRead: true,
      retrievedAt: "2026-01-01T12:00:00.000Z",
      parserVersion: 6,
    });
    const oldB = parseSbirkaSection({
      postId: "b2-2",
      html,
      legacyRead: true,
      retrievedAt: "2026-01-01T12:00:00.000Z",
      parserVersion: 6,
    });
    const newA = parseSbirkaSection({
      postId: "b2-1",
      html,
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    });
    const newB = parseSbirkaSection({
      postId: "b2-2",
      html,
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    });

    for (const pair of [
      [oldA, oldB],
      [oldA, newB],
      [newA, oldB],
      [newA, newB],
    ] as const) {
      const composed = compose(pair).unwrap(
        "Expected same-section pair with identical printed words to compose",
      );
      expect(composed.plan.publications).toHaveLength(2);
    }

    // Mutating a word inside the competing section still returns section-conflict.
    const altered = parseSbirkaSection({
      postId: "b2-3",
      html: sbirkaReportHtml({
        obsah,
        sectionHtml: `<p>1. První oddíl</p>${bodyHtml}<p>Navíc.</p>`,
      }),
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    });
    const conflict = compose([oldA, altered]);
    expect(Result.isError(conflict)).toBe(true);
    if (Result.isOk(conflict)) {
      return panic("Expected section-conflict");
    }
    expect(conflict.error.reason).toBe("section-conflict");
    return undefined;
  },
);

test("B3: Roman list before contents with one item wrapped in one post composes in all mixtures", () => {
  const obsah =
    "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První oddíl<br>2. Druhý oddíl<br>III. Závěr";
  const htmlA = sbirkaReportHtml({
    pre: `<p>I. první věc<br>II. druhá věc<br>III. třetí věc</p>`,
    obsah,
    sectionHtml: `<p>1. První oddíl</p><p>Text 1.</p>`,
  });
  const htmlB = sbirkaReportHtml({
    pre: `<p>I. první věc<br>II. druhá<br>věc<br>III. třetí věc</p>`,
    obsah,
    sectionHtml: `<p>2. Druhý oddíl</p><p>Text 2.</p>`,
  });
  const oldA = parseSbirkaSection({
    postId: "b3-1",
    html: htmlA,
    legacyRead: true,
  });
  const oldB = parseSbirkaSection({
    postId: "b3-2",
    html: htmlB,
    legacyRead: true,
  });
  const newA = parseSbirkaSection({ postId: "b3-1", html: htmlA });
  const newB = parseSbirkaSection({ postId: "b3-2", html: htmlB });

  for (const pair of [
    [oldA, oldB],
    [oldA, newB],
    [newA, oldB],
    [newA, newB],
  ] as const) {
    const composed = compose(pair).unwrap(
      "Expected Roman list before contents to compose",
    );
    expect(composed.payload.text).toContain("Text 1.");
    expect(composed.payload.text).toContain("Text 2.");
  }
});

test("Condition 1: printed words, diacritics, digits, negations and signs stay strict; marks, spaces, block borders out; raised number matches and newest wins", () => {
  // Formatting marks, links, roles, listDepth, spaces, and block borders do not conflict.
  const plainPart = withSectionBlocks(
    section(1, "Section 1", "c1-old", {
      retrievedAt: "2026-01-01T12:00:00.000Z",
      parserVersion: 6,
    }),
    [paragraph("§ 10 - 25 % není sporné: 102.", "b0")],
    [paragraph("Section 1", "b1")],
    [paragraph("Common closing", "b2")],
  );
  const markedRaisedPart = withSectionBlocks(
    section(2, "Section 2", "c1-new", {
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    }),
    [
      {
        type: "paragraph",
        id: "n0",
        anchorId: "n0",
        role: "quote",
        listDepth: 1,
        inlines: [
          { type: "bold", children: [{ type: "text", text: "§ 10" }] },
          { type: "text", text: " - " },
          {
            type: "link",
            href: "https://example.test/pct",
            children: [{ type: "text", text: "25 %" }],
          },
        ],
        plainText: "§ 10 - 25 %",
      },
      {
        type: "paragraph",
        id: "n1",
        anchorId: "n1",
        inlines: [
          {
            type: "italic",
            children: [{ type: "text", text: "není sporné:" }],
          },
          { type: "text", text: " 10" },
          { type: "superscript", children: [{ type: "text", text: "2" }] },
          { type: "text", text: "." },
        ],
        plainText: "není sporné: 10^2.",
      },
    ],
    [paragraph("Section 2", "n2")],
    [paragraph("Common closing", "n3")],
  );

  for (const order of [
    [plainPart, markedRaisedPart],
    [markedRaisedPart, plainPart],
  ] as const) {
    const composed = compose(order).unwrap(
      "Expected raised number old '102' and new '10^2' to compose",
    );
    expect(composed.payload.text).toContain("10^2.");
    expect(composed.payload.text).toContain("Section 1");
    expect(composed.payload.text).toContain("Section 2");
  }

  // Literal "10^2" and Unicode "10²" also match old "102", with newest winning.
  const caretPart = withSectionBlocks(
    section(2, "Section 2", "c1-caret", {
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    }),
    [paragraph("§ 10 - 25 % není sporné: 10^2.", "c0")],
    [paragraph("Section 2", "c1")],
    [paragraph("Common closing", "c2")],
  );
  const caretComposed = compose([plainPart, caretPart]).unwrap();
  expect(caretComposed.payload.text).toContain("10^2.");

  // Every printed difference stays a conflict: diacritics, case, negation, signs (§ % -), digits, conflicting raised forms.
  const variants = [
    "§ 10 - 25 % neni sporné: 102.", // diacritic dropped
    "§ 10 - 25 % Není sporné: 102.", // case changed
    "§ 10 - 25 % je sporné: 102.", // negation flipped
    "10 - 25 % není sporné: 102.", // § dropped
    "§ 10 25 % není sporné: 102.", // - dropped
    "§ 10 - 25 není sporné: 102.", // % dropped
    "§ 10 - 25 % není sporné: 10^3.", // different raised digit
    "§ 10 - 25 % není sporné: 10 2.", // space splits digits
    "§ 10 - 25 % nenísporné: 102.", // space removed between words
  ];
  for (const text of variants) {
    const altered = withSectionBlocks(
      section(2, "Section 2", "c1-bad"),
      [paragraph(text, "x0")],
      [paragraph("Section 2", "x1")],
      [paragraph("Common closing", "x2")],
    );
    const conflict = compose([plainPart, altered]);
    expect(Result.isError(conflict)).toBe(true);
    if (Result.isOk(conflict)) {
      return panic(`Expected conflict for variant: ${text}`);
    }
    expect(conflict.error.reason).toBe("common-context-conflict");
  }

  // Two competing explicit raised readings ("10^2" vs "1^02") stay a conflict.
  const badRaised = withSectionBlocks(
    section(3, "Section 3", "c1-bad-raised", {
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    }),
    [paragraph("§ 10 - 25 % není sporné: 1^02.", "r0")],
    [paragraph("Section 3", "r1")],
    [paragraph("Common closing", "r2")],
  );
  expect(Result.isError(compose([caretPart, badRaised]))).toBe(true);
  return undefined;
});

test("Condition 2: table cell border and footnote sign are never dissolved into adjacent numbers", () => {
  // Table "1 | 250" vs "1250" is a conflict.
  const tableBlock: Block = {
    type: "table",
    id: "t0",
    anchorId: "t-0",
    rows: [
      [
        { inlines: [{ type: "text", text: "1" }], plainText: "1" },
        { inlines: [{ type: "text", text: "250" }], plainText: "250" },
      ],
    ],
    plainText: "1\t250",
  };
  const tablePart = withSectionBlocks(
    section(1, "Section 1", "c2-table"),
    [tableBlock],
    [paragraph("Section 1", "s1")],
    [paragraph("Common closing", "e1")],
  );
  const gluedNumberPart = withSectionBlocks(
    section(2, "Section 2", "c2-glued"),
    [paragraph("1250", "p0")],
    [paragraph("Section 2", "s2")],
    [paragraph("Common closing", "e2")],
  );
  const tableConflict = compose([tablePart, gluedNumberPart]);
  expect(Result.isError(tableConflict)).toBe(true);
  if (Result.isOk(tableConflict)) {
    return panic("Expected table cell border conflict");
  }
  expect(tableConflict.error.reason).toBe("common-context-conflict");

  // Table "1 | 250" DOES compose with legacy two-paragraph reading ["1", "250"].
  const twoParaPart = withSectionBlocks(
    section(2, "Section 2", "c2-two-para"),
    [paragraph("1", "p0"), paragraph("250", "p1")],
    [paragraph("Section 2", "s2")],
    [paragraph("Common closing", "e2")],
  );
  expect(Result.isOk(compose([tablePart, twoParaPart]))).toBe(true);

  // Footnote call link "250" + <a href="#fn-1"><sup>1</sup></a> vs "2501" is a conflict.
  const footnoteCallPart = withSectionBlocks(
    section(1, "Section 1", "c2-fn-call"),
    [
      {
        type: "paragraph",
        id: "f0",
        anchorId: "f0",
        inlines: [
          { type: "text", text: "250" },
          {
            type: "link",
            href: "#fn-1",
            children: [
              { type: "superscript", children: [{ type: "text", text: "1" }] },
            ],
          },
        ],
        plainText: "250^1",
      },
    ],
    [paragraph("Section 1", "s1")],
    [paragraph("Common closing", "e1")],
  );
  const mergedFootnoteNumber = withSectionBlocks(
    section(2, "Section 2", "c2-fn-merged"),
    [paragraph("2501", "p0")],
    [paragraph("Section 2", "s2")],
    [paragraph("Common closing", "e2")],
  );
  const fnCallConflict = compose([footnoteCallPart, mergedFootnoteNumber]);
  expect(Result.isError(fnCallConflict)).toBe(true);
  if (Result.isOk(fnCallConflict)) {
    return panic("Expected footnote call boundary conflict");
  }
  expect(fnCallConflict.error.reason).toBe("common-context-conflict");

  // Raised footnote call with bracket "250¹⁾" vs "2501" is a conflict.
  const bracketCallPart = withSectionBlocks(
    section(1, "Section 1", "c2-fn-bracket"),
    [paragraph("250¹⁾", "fb0")],
    [paragraph("Section 1", "s1")],
    [paragraph("Common closing", "e1")],
  );
  expect(Result.isError(compose([bracketCallPart, mergedFootnoteNumber]))).toBe(
    true,
  );

  // Footnote block label "1" before "250" vs "1250" is a conflict.
  const footnoteBlockPart = withSectionBlocks(
    section(1, "Section 1", "c2-fn-block"),
    [
      {
        type: "paragraph",
        id: "fn0",
        anchorId: "fn-1",
        note: { type: "footnote", label: "1", noteId: "fn-1" },
        inlines: [{ type: "text", text: "250" }],
        plainText: "250",
      },
    ],
    [paragraph("Section 1", "s1")],
    [paragraph("Common closing", "e1")],
  );
  expect(Result.isError(compose([footnoteBlockPart, gluedNumberPart]))).toBe(
    true,
  );
  return undefined;
});

test("Condition 3: newest reading (parserVersion and retrievedAt) wins independently of arrival order", () => {
  const olderPrefix = [paragraph("1. A long item\n2. Next item", "p0")];
  const newerPrefix = [
    paragraph("1. A long item", "n0"),
    paragraph("2. Next item", "n1"),
  ];

  // 3a: Section 2 was read later than section 1 (same/omitted parserVersion).
  const olderSec1 = withSectionBlocks(
    section(1, "Section 1", "post-1", {
      retrievedAt: "2026-01-01T12:00:00.000Z",
    }),
    olderPrefix,
    [paragraph("Section 1", "s1")],
    [paragraph("Common closing", "e1")],
  );
  const newerSec2 = withSectionBlocks(
    section(2, "Section 2", "post-2", {
      retrievedAt: "2027-01-01T12:00:00.000Z",
    }),
    newerPrefix,
    [paragraph("Section 2", "s2")],
    [paragraph("Common closing", "e2")],
  );
  const orderAB = compose([olderSec1, newerSec2]).unwrap();
  const orderBA = compose([newerSec2, olderSec1]).unwrap();
  expect(orderAB).toEqual(orderBA);
  expect(orderAB.payload.text).toBe(
    "1. A long item\n\n2. Next item\n\nSection 1\n\nSection 2\n\nCommon closing",
  );
  expect(
    orderAB.contextLayouts.map(({ publication: p, representation }) => [
      p.sourceDocumentId,
      representation,
    ]),
  ).toEqual([
    ["post-1", "alternate-wrapping"],
    ["post-2", "displayed"],
  ]);

  // 3b: Same retrievedAt, higher parserVersion wins regardless of arrival order.
  const v6Sec1 = withSectionBlocks(
    section(1, "Section 1", "post-v6", {
      retrievedAt: "2026-06-01T12:00:00.000Z",
      parserVersion: 6,
    }),
    olderPrefix,
    [paragraph("Section 1", "s1")],
    [paragraph("Common closing", "e1")],
  );
  const v7Sec2 = withSectionBlocks(
    section(2, "Section 2", "post-v7", {
      retrievedAt: "2026-06-01T12:00:00.000Z",
      parserVersion: 7,
    }),
    newerPrefix,
    [paragraph("Section 2", "s2")],
    [paragraph("Common closing", "e2")],
  );
  const vOrder1 = compose([v6Sec1, v7Sec2]).unwrap();
  const vOrder2 = compose([v7Sec2, v6Sec1]).unwrap();
  expect(vOrder1).toEqual(vOrder2);
  expect(vOrder1.payload.text).toBe(
    "1. A long item\n\n2. Next item\n\nSection 1\n\nSection 2\n\nCommon closing",
  );

  // 3c: Same-ordinal competing sections pick newest reading's structure in both arrival orders.
  const sameOld = withSectionBlocks(
    section(1, "Alpha\nBeta", "dup-old", {
      retrievedAt: "2026-01-01T12:00:00.000Z",
      parserVersion: 6,
    }),
    [paragraph("Common opening", "o1")],
    [paragraph("Alpha\nBeta", "s1")],
    [paragraph("Common closing", "e1")],
  );
  const sameNew = withSectionBlocks(
    section(1, "Alpha", "dup-new", {
      retrievedAt: "2027-01-01T12:00:00.000Z",
      parserVersion: 7,
    }),
    [paragraph("Common opening", "o2")],
    [paragraph("Alpha", "s2a"), paragraph("Beta", "s2b")],
    [paragraph("Common closing", "e2")],
  );
  const dupOrder1 = compose([sameOld, sameNew]).unwrap();
  const dupOrder2 = compose([sameNew, sameOld]).unwrap();
  expect(dupOrder1).toEqual(dupOrder2);
  expect(dupOrder1.payload.text).toBe(
    "Common opening\n\nAlpha\n\nBeta\n\nCommon closing",
  );
});

test("Condition 4 (composer): unique content outside the shared stretch is kept whole in section order", () => {
  const uniqueTable: Block = {
    type: "table",
    id: "ut1",
    anchorId: "t-1",
    rows: [
      [
        {
          inlines: [{ type: "text", text: "Only in part 1" }],
          plainText: "Only in part 1",
        },
      ],
    ],
    plainText: "Only in part 1",
  };
  const uniqueHeading: Block = {
    type: "heading",
    id: "uh2",
    anchorId: "h-2",
    level: 2,
    role: "section-heading",
    inlines: [{ type: "text", text: "Unique heading 2" }],
    plainText: "Unique heading 2",
  };
  const part1 = withSectionBlocks(
    section(1, "", "u-1"),
    [paragraph("Shared intro", "p1")],
    [paragraph("Only part 1 prose.", "s1a"), uniqueTable],
    [paragraph("Shared closing", "c1")],
    ["Statute A"],
  );
  const part2 = withSectionBlocks(
    section(2, "", "u-2"),
    [paragraph("Shared intro", "p2")],
    [uniqueHeading, paragraph("Only part 2 prose.", "s2b")],
    [paragraph("Shared closing", "c2")],
    ["Statute B"],
  );
  const composed = compose([part2, part1]).unwrap();
  const ast = composed.payload.ast;
  if (!hasUsableAst(ast)) {
    return panic("Expected usable composed AST");
  }
  expect(ast.blocks.map(({ type, plainText }) => [type, plainText])).toEqual([
    ["paragraph", "Shared intro"],
    ["paragraph", "Only part 1 prose."],
    ["table", "Only in part 1"],
    ["heading", "Unique heading 2"],
    ["paragraph", "Only part 2 prose."],
    ["paragraph", "Shared closing"],
  ]);
  if (ast.metadata.type === "guidance") {
    return panic("Expected decision metadata");
  }
  expect(ast.metadata.statutes).toEqual(["Statute A", "Statute B"]);
  return undefined;
});

test("Condition 6: case-law.collection-word-stream-composition (same words = composes, one word changed = conflict, any mixture, any order)", async () => {
  const vocab = [
    "soud",
    "žalobce",
    "nárok",
    "lhůta",
    "§",
    "25",
    "%",
    "-",
    "není",
    "věc",
    "právo",
    "smlouva",
    "důkaz",
  ] as const;
  const wordArb = fc.constantFrom(...vocab);
  const stretchArb = fc.array(wordArb, { minLength: 4, maxLength: 14 });
  const renderingArb = fc.constantFrom(
    "plain-p",
    "br-split",
    "bold-wrap",
    "em-wrap-p",
    "table-cells",
    "foreign-link",
  );
  const renderHtml = (words: readonly string[], style: string): string => {
    const mid = Math.max(1, Math.floor(words.length / 2));
    const left = words.slice(0, mid).join(" ");
    const right = words.slice(mid).join(" ");
    switch (style) {
      case "plain-p":
        return `<p>${words.join(" ")}</p>`;
      case "br-split":
        return `<p>${left}<br>${right}</p>`;
      case "bold-wrap":
        return `<p><strong>${left}</strong> ${right}</p>`;
      case "em-wrap-p":
        return `<em>\n<p>${left}</p>\n<p>${right}</p>\n</em>`;
      case "table-cells":
        return `<table><tbody><tr><td>${left}</td><td>${right}</td></tr></tbody></table>`;
      case "foreign-link":
        return `<p><a href="https://example.com/a">${left}</a> ${right}</p>`;
      default:
        return `<p>${words.join(" ")}</p>`;
    }
  };

  await assertProperty(
    "case-law.collection-word-stream-composition",
    fc.property(
      stretchArb,
      stretchArb,
      fc.tuple(renderingArb, renderingArb, renderingArb),
      fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
      fc.shuffledSubarray([0, 1, 2], { minLength: 3, maxLength: 3 }),
      fc.nat(),
      (introWords, closingWords, styles, legacyFlags, order, mutIdx) => {
        const obsah =
          "OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První<br>2. Druhý<br>3. Třetí<br>III. Závěr";
        const names = ["První", "Druhý", "Třetí"] as const;
        const parts = names.map((name, i) =>
          parseSbirkaSection({
            postId: `prop-${i + 1}`,
            legacyRead: legacyFlags[i],
            retrievedAt: `2026-0${i + 1}-01T12:00:00.000Z`,
            parserVersion: legacyFlags[i] ? 6 : 7,
            html: sbirkaReportHtml({
              obsah,
              intro: renderHtml(introWords, styles[i] ?? "plain-p"),
              sectionHtml: `<p>${i + 1}. ${name}</p><p>Unikátní text ${i + 1}.</p>`,
              closing: renderHtml(
                closingWords,
                styles[(i + 1) % 3] ?? "plain-p",
              ),
            }),
          }),
        );
        const ordered = order.map((i) => parts[i] ?? panic("Missing part"));
        const canonical = compose(parts).unwrap(
          "Expected identical printed words to compose in canonical order",
        );
        const permuted = compose(ordered).unwrap(
          "Expected identical printed words to compose in any arrival order",
        );
        expect(permuted).toEqual(canonical);
        expect(canonical.payload.text).toContain("Unikátní text 1.");
        expect(canonical.payload.text).toContain("Unikátní text 2.");
        expect(canonical.payload.text).toContain("Unikátní text 3.");

        // Mutating one word in the shared stretch conflicts in any mixture and order.
        const pos = mutIdx % introWords.length;
        const mutatedIntro = introWords.map((w, idx) =>
          idx === pos ? `${w}X` : w,
        );
        const badPart = parseSbirkaSection({
          postId: "prop-2",
          legacyRead: legacyFlags[1],
          retrievedAt: "2026-02-01T12:00:00.000Z",
          parserVersion: legacyFlags[1] ? 6 : 7,
          html: sbirkaReportHtml({
            obsah,
            intro: renderHtml(mutatedIntro, styles[1]),
            sectionHtml: `<p>2. Druhý</p><p>Unikátní text 2.</p>`,
            closing: renderHtml(closingWords, styles[2]),
          }),
        });
        const badParts = [parts[0]!, badPart, parts[2]!];
        const badOrdered = order.map(
          (i) => badParts[i] ?? panic("Missing bad part"),
        );
        const conflict = compose(badOrdered);
        expect(Result.isError(conflict)).toBe(true);
        if (Result.isOk(conflict)) {
          return panic("Expected one-word mutation to conflict");
        }
        expect(conflict.error.reason).toBe("common-context-conflict");
        return undefined;
      },
    ),
  );
});
