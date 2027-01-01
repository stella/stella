import type { ComponentProps } from "react";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import { isOwnKey } from "@stll/api-contract/own-key";
import { SOURCE_LICENCES } from "@stll/api-contract/source-attribution";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import type {
  DocumentAst,
  Inline,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import {
  PARAGRAPH_ROLES,
  PUBLISHER_SUMMARY_ROLES,
} from "@stll/legal-ast/document-ast";
import { SUPPLEMENT_PIECE_IDS } from "@stll/legal-ast/reader-text-fields";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import {
  euProvisionSourceUrl,
  locateEuProvisionCitations,
  locateInstrumentProvisionCitations,
} from "@stll/legal-atlas/eu-provision-citations";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  fakeReaderAdapters,
  renderReaderFixture,
} from "../tests/reader-adapters";
import { CitedProvisionExpansion, CitedProvisionPeek } from "./cited-provision";
import type { FullProvisionRead } from "./cited-provision";
import {
  DecisionText,
  prepareDecisionProvisionCards,
  prepareDecisionTextPlacements,
} from "./decision-text";
import { BlockRenderer, InlineContent } from "./document-ast-text";
import type { TextAnchor } from "./document-ast-text";
import { TextPlaceProvider } from "./lead-text";
import {
  DecisionReaderProvider,
  ReaderPresentationProvider,
} from "./reader-adapters";
import type { DecisionReaderAdapters } from "./reader-adapters";
import { ReaderDisclosure } from "./reader-disclosure";
import type { ReaderMarkRange } from "./reader-search";
import { decisionReaderTextPieces } from "./reader-text-pieces.logic";
import type {
  CitedProvisionTarget,
  DecisionProvisionAnchor,
  ProvisionPreviewData,
  ReaderDecision,
} from "./reader-types";

const text = "Soud odkázal na rozhodnutí 1 As 1/2026 a § 90.";

test("a later anchor opens the edition and clearing its marker keeps it open", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  const previousActEnvironment = Reflect.get(
    globalThis,
    "IS_REACT_ACT_ENVIRONMENT",
  );
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (landingAnchorId?: string) => {
    act(() => {
      root.render(
        <ReaderDisclosure
          label="Further text of this decision from the source"
          landingAnchorId={landingAnchorId}
        >
          <p id="o19-p-4">The motion was denied.</p>
        </ReaderDisclosure>,
      );
    });
    return container.querySelector("button")?.getAttribute("aria-expanded");
  };
  try {
    expect(render()).toBe("false");
    expect(render("o19-p-4")).toBe("true");
    expect(render()).toBe("true");
  } finally {
    act(() => root.unmount());
    container.remove();
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
    await GlobalRegistrator.unregister();
  }
});

test("the instrument renderer receives the full printed path and every atomic target", () => {
  const printed =
    "čl. 6 ods. 1 a 3 Dohovoru o ochrane ľudských práv a základných slobôd";
  const citations = locateInstrumentProvisionCitations(printed);
  const received: string[] = [];
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: [
      {
        id: "international",
        anchorId: "international",
        type: "paragraph",
        plainText: printed,
        inlines: [{ type: "text", text: printed }],
      },
    ],
    annotationAnchors: [],
    statuteCitationAnchors: [],
    citationAnchors: [],
    unresolvedCitationAnchors: [],
    provisionAnchors: [],
    instrumentProvisions: {
      sources: citations.map((citation, index) => ({
        id: `international-${String(index)}`,
        citation,
        occurrence: {
          pieceId: "international",
          pieceText: printed,
          ...citation.provisionSpan,
          text: printed.slice(
            citation.provisionSpan.start,
            citation.provisionSpan.end,
          ),
        },
      })),
      render: (targets, children) => {
        received.push(...targets.map(({ label }) => label));
        return <span>{children}</span>;
      },
    },
  });
  expect(placements.failures).toEqual([]);
  const anchor = placements.anchorsByPieceId["international"]?.at(0);
  expect(anchor).toBeDefined();
  if (anchor === undefined) {
    return;
  }
  expect(
    renderToStaticMarkup(
      anchor.render("čl. 6 ods. 1 a 3", { isRangeStart: true }),
    ),
  ).toContain("čl. 6 ods. 1 a 3");
  expect(received).toEqual([
    "Article 6, paragraph 1",
    "Article 6, paragraph 3",
  ]);
});

test("an overlapping link reports only the covered occurrence of a repeated instrument target", () => {
  const article = "Article 6";
  const citationText = `${article} GDPR`;
  const printed = `${citationText}; ${citationText}`;
  const citations = locateInstrumentProvisionCitations(printed);
  expect(citations).toHaveLength(2);
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: [
      {
        id: "repeated",
        anchorId: "repeated",
        type: "paragraph",
        plainText: printed,
        inlines: [{ type: "text", text: printed }],
      },
    ],
    annotationAnchors: [],
    statuteCitationAnchors: [],
    citationAnchors: [],
    unresolvedCitationAnchors: [],
    provisionAnchors: [],
    externalProvisionAnchors: [
      {
        id: "covering-link",
        exactSpan: { blockId: "repeated", start: 0, end: citationText.length },
        sentenceText: printed,
        spanStart: 0,
        reference: {
          letter: null,
          section: 6,
          sectionSuffix: null,
          subsection: null,
          unit: "article",
        },
        target: { href: "https://eur-lex.europa.eu/" },
      },
    ],
    instrumentProvisions: {
      sources: citations.map((citation) => ({
        id: "article-6",
        citation,
        occurrence: {
          pieceId: "repeated",
          pieceText: printed,
          ...citation.provisionSpan,
          text: article,
        },
      })),
      render: (_targets, children) => <span>{children}</span>,
    },
  });
  expect(placements.failures).toEqual([
    { id: "article-6", reason: "span-overlap" },
  ]);
  const surviving = placements.anchorsByPieceId["repeated"]?.filter(({ key }) =>
    key.startsWith("instrument-provision:"),
  );
  expect(surviving?.map(({ start }) => start)).toEqual([
    printed.lastIndexOf(article),
  ]);
});

const ast = {
  blocks: [
    {
      type: "heading",
      id: "heading",
      anchorId: "h-1",
      level: 1,
      inlines: [{ type: "text", text: "Odůvodnění" }],
      plainText: "Odůvodnění",
    },
    {
      type: "paragraph",
      id: "paragraph",
      anchorId: "p-7",
      number: 48,
      inlines: [{ type: "text", text }],
      plainText: text,
    },
  ],
  metadata: {
    caseNumber: "2 As 2/2026",
    court: "Nejvyšší správní soud",
    decisionDate: null,
    decisionType: null,
    ecli: null,
    keywords: [],
    statutes: [],
  },
  source: {
    system: "fixture",
    documentId: "decision",
    webUrl: "https://court.example/decision",
    printUrl: "",
  },
  version: 1,
} satisfies DocumentAst;
const absent = {
  type: TEXT_FIELD_TYPE.ABSENT,
  reason: TEXT_ABSENCE_REASON.NOT_PUBLISHED,
} as const;
const decision = {
  caseNumber: "2 As 2/2026",
  caseNumberType: "case-number",
  country: "CZE",
  court: "Nejvyšší správní soud",
  courtAbbreviation: null,
  courtTier: "supreme",
  documentAst: ast,
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: false,
  fulltext: null,
  id: "fixture-decision",
  judges: [],
  language: "cs",
  sourceAttributionUrl: "https://court.example/decision",
  bodySource: { textSource: "host" },
  textFields: {
    abstract: absent,
    headnote: absent,
    legalSentence: absent,
    summary: absent,
  },
} satisfies ReaderDecision;

test.each([
  {
    block: "a reporter's syllabus",
    role: "syllabus",
    source: { adapterKey: "us-courtlistener" },
    court: "Supreme Court of the United States",
    byline: "Abstract, source: court.example",
  },
  {
    block: "a court's thesis",
    role: "headnotes",
    source: { adapterKey: "pl-nsa" },
    court: "Naczelny Sąd Administracyjny",
    byline: "Legal sentence, written by Naczelny Sąd Administracyjny",
  },
] as const)(
  "$block is signed only by whom its source establishes",
  ({ byline, court, role, source }) => {
    const words = "Synthetic point of law.";
    const markup = renderReaderFixture(
      <DecisionText
        decision={{
          ...decision,
          court,
          source,
          documentAst: {
            ...ast,
            blocks: [
              {
                type: "paragraph",
                role,
                id: "note",
                anchorId: "note",
                plainText: words,
                inlines: [{ type: "text", text: words }],
              },
            ],
          },
        }}
        decisionId={decision.id}
        placements={{
          anchorsByPieceId: {},
          drawnAnswerIds: new Set(),
          provisionsByAnchorId: new Map(),
          failures: [],
        }}
      />,
    );
    const shown = markup.replaceAll(/<[^>]*>/gu, "");
    expect(shown).toContain(byline);
    expect(shown.includes("written by")).toBe(byline.includes("written by"));
  },
);

test("every paragraph the court printed stands on the page once, whatever its role", async () => {
  const noPlacements = {
    anchorsByPieceId: {},
    drawnAnswerIds: new Set<string>(),
    provisionsByAnchorId: new Map(),
    failures: [],
  };
  const wordsOf = (role: string) => `Words of ${role} 10 As 124/2025 – 45.`;
  const paragraphOf = (role: ParagraphRole) => ({
    type: "paragraph" as const,
    role,
    id: `p-${role}`,
    anchorId: `p-${role}`,
    plainText: wordsOf(role),
    inlines: [{ type: "text" as const, text: wordsOf(role) }],
  });
  await assertProperty(
    "every paragraph the court printed stands on the page once, whatever its role",
    fc.property(
      fc.shuffledSubarray([...PARAGRAPH_ROLES], { minLength: 1 }),
      fc.constantFrom(...DECISION_PRIMARY_REFERENCE_TYPES),
      fc.constantFrom("CZE", "SVK", "USA"),
      fc.constantFrom(null, "Judgment plaintext."),
      (roles, caseNumberType, country, fulltext) => {
        const markup = renderReaderFixture(
          <DecisionText
            decision={{
              ...decision,
              caseNumberType,
              country,
              fulltext,
              documentAst: { ...ast, blocks: roles.map(paragraphOf) },
            }}
            decisionId={decision.id}
            placements={noPlacements}
          />,
        );
        for (const role of roles) {
          expect(markup.split(wordsOf(role))).toHaveLength(2);
          expect(markup.split(`data-anchor="p-${role}"`)).toHaveLength(2);
        }
      },
    ),
  );
});

test("a decision of which only the case number is stored says the text is missing", () => {
  const printed = "č. j. 10 As 124/2025 – 45";
  const markup = renderReaderFixture(
    <DecisionText
      decision={{
        ...decision,
        documentAst: {
          ...ast,
          blocks: [
            {
              type: "paragraph",
              role: "case-number",
              id: "docket",
              anchorId: "docket",
              plainText: printed,
              inlines: [{ type: "text", text: printed }],
            },
          ],
        },
      }}
      decisionId={decision.id}
      placements={{
        anchorsByPieceId: {},
        drawnAnswerIds: new Set(),
        provisionsByAnchorId: new Map(),
        failures: [],
      }}
    />,
  );
  expect(markup).toContain(printed);
  expect(markup).toContain("<p>absent</p>");
});

test("publisher annotations retain accessible activation with a plaintext or absent body", () => {
  const note = "Publisher headnote.";
  const topMatter: DocumentAst = {
    ...ast,
    blocks: [
      {
        type: "paragraph",
        role: "headnotes",
        id: "note",
        anchorId: "note",
        plainText: note,
        inlines: [{ type: "text", text: note }],
      },
    ],
  };
  for (const fulltext of [null, "Judgment plaintext."]) {
    for (const anchorId of ["note", "fulltext:0"]) {
      const documentAst = {
        ...topMatter,
        blocks: topMatter.blocks.map((block) => ({
          ...block,
          id: anchorId,
          anchorId,
        })),
      };
      const markup = renderReaderFixture(
        <DecisionText
          decision={{ ...decision, documentAst, fulltext }}
          decisionId={decision.id}
          isHydrated
          annotationAnchors={[
            {
              id: "saved-note",
              kind: "comment",
              blockAnchorId: anchorId,
              quote: note,
              startOffset: 0,
              endOffset: note.length,
              color: null,
              style: null,
              activationLabel: "Open saved publisher annotation",
            },
          ]}
          onAnnotationActivate={() => undefined}
          placements={{
            anchorsByPieceId: {},
            drawnAnswerIds: new Set(),
            provisionsByAnchorId: new Map(),
            failures: [],
          }}
        />,
      );
      expect(markup).toContain("Open saved publisher annotation");
      expect(markup).toContain(note);
      expect(markup).toContain('class="sr-only"');
      // One control, named by the note's words and labelled once.
      expect(
        markup.match(/aria-label="Open saved publisher annotation: “[^"]+”"/gu),
      ).toHaveLength(1);
      expect(markup.match(/>Open saved publisher annotation</gu)).toHaveLength(
        1,
      );
      if (fulltext !== null && anchorId === "fulltext:0") {
        expect(markup).not.toContain("Judgment plaintext.");
        expect(markup.match(/data-anchor="fulltext:0"/gu)).toHaveLength(1);
      }
    }
  }
});

test("an answer in a plain-text abstract has one control, its words", () => {
  const note = "The publisher's abstract.";
  const answer = {
    id: "abstract-answer",
    kind: "highlight",
    blockAnchorId: "supplement-abstract:0",
    quote: note,
    startOffset: 0,
    endOffset: note.length,
    color: "sky",
    style: "underline",
    activationLabel: "Open abstract answer",
  } as const;
  const markup = renderReaderFixture(
    <DecisionText
      decision={{
        ...decision,
        textFields: {
          ...decision.textFields,
          abstract: { type: TEXT_FIELD_TYPE.PRESENT, text: note },
        },
      }}
      decisionId={decision.id}
      isHydrated
      annotationAnchors={[answer]}
      onAnnotationActivate={() => undefined}
      placements={prepareDecisionTextPlacements({
        adapters: fakeReaderAdapters,
        blocks: ast.blocks,
        annotationAnchors: [answer],
        citationAnchors: [],
        provisionAnchors: [],
        statuteCitationAnchors: [],
        unresolvedCitationAnchors: [],
      })}
    />,
  );
  const controls = markup.match(/<button[^>]*Open abstract answer[^>]*>/gu);
  expect(controls).toHaveLength(1);
  // The words are the answer's one keyboard stop. The abstract is folded by
  // default, so the stop is reached once the reader opens it, as a folded
  // head matter answer is.
  expect(controls?.[0]).toContain('aria-label="Open abstract answer"');
  expect(controls?.[0]).not.toContain('tabindex="-1"');
});

test("an answer starting in a numbered legal sentence's separator keeps one keyboard stop", () => {
  const published =
    "I. Nabídka služby za úplatu je obchodní praktikou.; " +
    "II. Zpoplatnění hovoru je informací podstatnou pro spotřebitele.";
  const separator = published.indexOf(";");
  for (const startOffset of [separator, separator + 1]) {
    const answer = {
      id: "separator-answer",
      kind: "highlight",
      blockAnchorId: "supplement-legal-sentence:0",
      quote: published.slice(startOffset, startOffset + 12),
      startOffset,
      endOffset: startOffset + 12,
      color: "sky",
      style: "underline",
      activationLabel: "Open separator answer",
    } as const;
    const markup = renderReaderFixture(
      <DecisionText
        decision={{
          ...decision,
          textFields: {
            ...decision.textFields,
            legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: published },
          },
        }}
        decisionId={decision.id}
        isHydrated
        annotationAnchors={[answer]}
        onAnnotationActivate={() => undefined}
        placements={prepareDecisionTextPlacements({
          adapters: fakeReaderAdapters,
          blocks: ast.blocks,
          annotationAnchors: [answer],
          citationAnchors: [],
          provisionAnchors: [],
          statuteCitationAnchors: [],
          unresolvedCitationAnchors: [],
        })}
      />,
    );
    const stops = (
      markup.match(/<button[^>]*Open separator answer[^>]*>/gu) ?? []
    ).filter((button) => !button.includes('tabindex="-1"'));
    expect(stops).toHaveLength(1);
  }
});

test("an answer only on a numbered legal sentence's separator is listed, not drawn", () => {
  const published =
    "I. Nabídka služby za úplatu je obchodní praktikou.; " +
    "II. Zpoplatnění hovoru je informací podstatnou pro spotřebitele.";
  const separator = published.indexOf(";");
  const answer = {
    id: "separator-only-answer",
    kind: "highlight",
    blockAnchorId: "supplement-legal-sentence:0",
    quote: ";",
    startOffset: separator,
    endOffset: separator + 1,
    color: "sky",
    style: "underline",
    activationLabel: "Open separator-only answer",
  } as const;
  const markup = renderReaderFixture(
    <DecisionText
      decision={{
        ...decision,
        textFields: {
          ...decision.textFields,
          legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: published },
        },
      }}
      decisionId={decision.id}
      isHydrated
      annotationAnchors={[answer]}
      onAnnotationActivate={() => undefined}
      placements={prepareDecisionTextPlacements({
        adapters: fakeReaderAdapters,
        blocks: ast.blocks,
        annotationAnchors: [answer],
        citationAnchors: [],
        provisionAnchors: [],
        statuteCitationAnchors: [],
        unresolvedCitationAnchors: [],
      })}
    />,
  );
  const controls =
    markup.match(/<button[^>]*Open separator-only answer[^>]*>/gu) ?? [];
  expect(controls).toHaveLength(1);
  expect(controls[0]).not.toContain('tabindex="-1"');
});

test("a field supplement preserves saved selectors in the web anchor namespace", () => {
  const note = "Same sentence.";
  const anchorId = "supplement-abstract:0";
  for (const collision of ["both", "id", "anchor"] as const) {
    const documentAst: DocumentAst = {
      ...ast,
      blocks: [
        {
          type: "paragraph",
          role: "headnotes",
          id: collision === "anchor" ? "publisher-host-id" : anchorId,
          anchorId: collision === "id" ? "publisher-host-anchor" : anchorId,
          plainText: note,
          inlines: [{ type: "text", text: note }],
        },
      ],
    };
    for (const fulltext of [null, "Judgment."]) {
      const markup = renderReaderFixture(
        <DecisionText
          decision={{
            ...decision,
            documentAst,
            fulltext,
            textFields: {
              ...decision.textFields,
              abstract: { type: TEXT_FIELD_TYPE.PRESENT, text: note },
            },
          }}
          decisionId={decision.id}
          isHydrated
          annotationAnchors={[
            {
              id: "saved-selector",
              kind: "comment",
              blockAnchorId: anchorId,
              quote: note,
              startOffset: 0,
              endOffset: note.length,
              color: null,
              style: null,
              activationLabel: "Open the preserved selector",
            },
          ]}
          onAnnotationActivate={() => undefined}
          placements={{
            anchorsByPieceId: {},
            drawnAnswerIds: new Set(),
            provisionsByAnchorId: new Map(),
            failures: [],
          }}
        />,
      );
      // MAIN's preexisting field/host ambiguity is retained without rekeying.
      expect(markup).not.toContain(`${anchorId}-2`);
      expect(
        markup.match(new RegExp(`data-anchor="${anchorId}"`, "gu")),
      ).toHaveLength(collision === "id" ? 1 : 2);
      if (fulltext !== null) {
        expect(markup).not.toContain("Judgment.");
      }
    }
  }
});

test("each additional edition is folded intact without supplying primary headnotes or references", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  try {
    const editions = ["41", "72"].map((sourceRowId) => {
      const blocks = (["headnotes", "case-number", "dissent"] as const).map(
        (role) => {
          const id = `opinion-${sourceRowId}-${role}`;
          return {
            id,
            anchorId: id,
            role,
            type: "paragraph",
            inlines: [{ type: "text", text: id }],
            plainText: id,
          } satisfies DocumentAst["blocks"][number];
        },
      );
      return { sourceRowId, blocks };
    });
    const documentAst = {
      ...ast,
      furtherEditions: editions,
    } satisfies DocumentAst;
    for (const [label, landingAnchorId] of [
      ["Further text of this decision from the source", undefined],
      ["نص إضافي لهذا القرار من المصدر", "opinion-72-dissent"],
    ] as const) {
      for (const legalSentence of [
        absent,
        { type: TEXT_FIELD_TYPE.PRESENT, text: "Primary note." },
      ] as const) {
        const markup = renderToStaticMarkup(
          <DecisionReaderProvider
            adapters={{
              ...fakeReaderAdapters,
              messages: {
                ...fakeReaderAdapters.messages,
                "caseLaw.reader.otherEdition": label,
              },
            }}
          >
            <DecisionText
              decision={{
                ...decision,
                documentAst,
                textFields: {
                  ...decision.textFields,
                  legalSentence,
                },
              }}
              decisionId={decision.id}
              landingAnchorId={landingAnchorId}
              placements={{
                anchorsByPieceId: {},
                drawnAnswerIds: new Set(),
                provisionsByAnchorId: new Map(),
                failures: [],
              }}
            />
          </DecisionReaderProvider>,
        );
        const document = new DOMParser().parseFromString(markup, "text/html");
        const folds = document.querySelectorAll(".reader-apparatus");
        expect(folds).toHaveLength(editions.length);
        const topMatter = document.querySelector(
          '[data-slot="decision-top-matter"]',
        );
        if (legalSentence.type === TEXT_FIELD_TYPE.ABSENT) {
          expect(topMatter).toBeNull();
        } else {
          expect(topMatter?.textContent).toContain(legalSentence.text);
        }
        for (const [index, { blocks }] of editions.entries()) {
          const fold = folds[index];
          const trigger = fold?.querySelector(
            '[data-slot="collapsible-trigger"]',
          );
          expect(trigger?.textContent).toBe(label);
          const landsHere = blocks.some(
            ({ anchorId }) => anchorId === landingAnchorId,
          );
          expect(trigger?.getAttribute("aria-expanded")).toBe(
            String(landsHere),
          );
          const panel = fold?.querySelector('[data-slot="collapsible-panel"]');
          expect(panel?.hasAttribute("hidden")).toBe(!landsHere);
          expect(panel?.textContent).not.toContain(text);
          for (const block of blocks) {
            expect(panel?.textContent).toContain(block.plainText);
            expect(
              document.body.textContent.split(block.plainText),
            ).toHaveLength(2);
          }
        }
      }
    }
  } finally {
    await GlobalRegistrator.unregister();
  }
});

const publisherParagraph = (
  id: string,
  role: ParagraphRole | undefined,
  plainText: string,
) => ({
  type: "paragraph" as const,
  id,
  anchorId: id,
  role,
  plainText,
  inlines: plainText === "" ? [] : [{ type: "text" as const, text: plainText }],
});

const contents = (role: ParagraphRole) => [
  publisherParagraph("contents", role, "Grounds\nCosts"),
  ...["Grounds", "Costs"].map((title) => ({
    type: "heading" as const,
    id: title,
    anchorId: title,
    level: 2 as const,
    plainText: title,
    inlines: [{ type: "text" as const, text: title }],
  })),
];

const presentField = (value: string) =>
  ({ type: TEXT_FIELD_TYPE.PRESENT, text: value }) as const;

const renderPublisherMatter = (
  documentAst: DocumentAst,
  fields: Partial<ReaderDecision["textFields"]>,
) => {
  const reading = {
    ...decision,
    documentAst,
    textFields: { ...decision.textFields, ...fields },
  };
  const markup = renderReaderFixture(
    <DecisionText
      decision={reading}
      decisionId={decision.id}
      placements={{
        anchorsByPieceId: {},
        drawnAnswerIds: new Set(),
        provisionsByAnchorId: new Map(),
        failures: [],
      }}
    />,
  );
  return { markup, pieces: decisionReaderTextPieces(reading) };
};

const judgment = publisherParagraph("body", undefined, "Judgment.");

test("a hidden source contents list leaves the publisher headnote visible", () => {
  const { markup } = renderPublisherMatter(
    { ...ast, blocks: contents("headnotes") },
    { legalSentence: presentField("Appeal dismissed.") },
  );
  expect(markup).not.toContain('data-anchor="contents"');
  expect(markup).toContain("Appeal dismissed.");
});

test("empty or whitespace headnotes before or after judgment leave the field visible", () => {
  for (const value of ["", "   "]) {
    const blank = publisherParagraph("blank", "headnotes", value);
    for (const blocks of [
      [judgment, blank],
      [blank, judgment],
    ]) {
      const { markup } = renderPublisherMatter(
        { ...ast, blocks },
        { legalSentence: presentField("Appeal dismissed.") },
      );
      expect(markup).toContain("Appeal dismissed.");
    }
  }
});

test("a folded edition keeps its own headnote alongside the primary field", () => {
  const { markup } = renderPublisherMatter(
    {
      ...ast,
      blocks: [judgment],
      furtherEditions: [
        {
          sourceRowId: "2",
          blocks: [publisherParagraph("eh", "headnotes", "Ed2 note")],
        },
      ],
    },
    { legalSentence: presentField("Primary note.") },
  );
  expect(markup).toContain("Ed2 note");
  expect(markup).toContain("Primary note.");
});

test("only printed primary sections replace fields and every drawn anchor has one text piece", async () => {
  const role = fc.constantFrom(...PUBLISHER_SUMMARY_ROLES);
  const field = (value: string) =>
    fc.constantFrom(absent, presentField("   "), presentField(value));
  await assertProperty(
    "only printed primary sections replace fields and every drawn anchor has one text piece",
    fc.property(
      fc.record({
        paragraphs: fc.array(
          fc.tuple(fc.option(role), fc.constantFrom("", "   ", "Printed")),
          { maxLength: 10 },
        ),
        hidden: fc.option(role),
        secondary: role,
        legalSentence: field("Publisher sentence."),
        abstract: field("Publisher abstract."),
      }),
      ({ paragraphs, hidden, secondary, legalSentence, abstract }) => {
        const primary = paragraphs.map(([kind, words], index) =>
          publisherParagraph(
            `p-${index}`,
            kind ?? undefined,
            words.trim() ? `${words} ${index}.` : words,
          ),
        );
        const { markup, pieces } = renderPublisherMatter(
          {
            ...ast,
            blocks: [...(hidden ? contents(hidden) : []), ...primary, judgment],
            furtherEditions: [
              {
                sourceRowId: "2",
                blocks: [
                  publisherParagraph("other", secondary, "Other edition."),
                ],
              },
            ],
          },
          { legalSentence, abstract },
        );
        for (const paragraph of primary) {
          if (paragraph.plainText.trim()) {
            expect(markup).toContain(paragraph.plainText);
          }
        }
        for (const [section, source] of Object.entries({
          legalSentence,
          abstract,
        })) {
          if (source.type === TEXT_FIELD_TYPE.ABSENT || !source.text.trim()) {
            continue;
          }
          const marked = primary.some(
            ({ role: kind, plainText }) =>
              plainText.trim() &&
              (section === "legalSentence"
                ? kind === "headnotes"
                : kind === "summary" || kind === "syllabus"),
          );
          expect(markup.split(source.text)).toHaveLength(marked ? 1 : 2);
        }
        const drawn = markup.match(/data-anchor="[^"]+"/gu) ?? [];
        expect(pieces).toHaveLength(drawn.length);
        expect(new Set(drawn).size).toBe(drawn.length);
        expect(new Set(drawn)).toEqual(
          new Set(pieces.map(({ anchorId }) => `data-anchor="${anchorId}"`)),
        );
      },
    ),
  );
});

for (const role of PUBLISHER_SUMMARY_ROLES) {
  test(`late ${role} stays inline and takes precedence over publisher fields`, () => {
    const printed = "Appeal dismissed.";
    const late = {
      type: "paragraph",
      id: "late",
      anchorId: "late",
      role,
      plainText: printed,
      inlines: [{ type: "text", text: printed }],
    } satisfies DocumentAst["blocks"][number];
    for (const fieldText of [printed, "The order stands."]) {
      const field = { type: TEXT_FIELD_TYPE.PRESENT, text: fieldText } as const;
      const reading = {
        ...decision,
        documentAst: { ...ast, blocks: [...ast.blocks, late] },
        textFields: {
          ...decision.textFields,
          ...(role === "headnotes"
            ? { legalSentence: field, summary: field }
            : { abstract: field }),
        },
      };
      const markup = renderReaderFixture(
        <DecisionText
          decision={reading}
          decisionId={decision.id}
          placements={{
            anchorsByPieceId: {},
            drawnAnswerIds: new Set(),
            provisionsByAnchorId: new Map(),
            failures: [],
          }}
        />,
      );
      expect(markup).not.toContain('data-slot="decision-top-matter"');
      expect(markup.split(printed)).toHaveLength(2);
      expect(markup.indexOf(printed)).toBeGreaterThan(markup.indexOf(text));
      expect(decisionReaderTextPieces(reading)).toEqual([
        ...decisionReaderTextPieces(decision),
        {
          anchorId: late.anchorId,
          kind: {
            fields:
              role === "headnotes"
                ? [
                    SUPPLEMENT_PIECE_IDS.legalSentence,
                    SUPPLEMENT_PIECE_IDS.summary,
                  ]
                : [SUPPLEMENT_PIECE_IDS.abstract],
          },
          text: printed,
        },
      ]);
    }
  });
}

test("only leading publisher matter folds or moves above the ruling", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  const previous = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const publisherLine = (
    id: string,
    role: "apparatus" | "headnotes" | "summary" | "syllabus",
  ) =>
    ({
      type: "paragraph",
      id,
      anchorId: id,
      role,
      plainText: id,
      inlines: [{ type: "text", text: id }],
    }) satisfies DocumentAst["blocks"][number];
  const late = [
    publisherLine("UOHSX001MSSZ", "apparatus"),
    publisherLine("Late headnote", "headnotes"),
    publisherLine("Late summary", "summary"),
    publisherLine("Late syllabus", "syllabus"),
  ];
  const blocks = [
    publisherLine("Publication information", "apparatus"),
    ...ast.blocks,
    ...late,
  ];
  try {
    act(() =>
      root.render(
        <DecisionReaderProvider adapters={fakeReaderAdapters}>
          <DecisionText
            decision={{ ...decision, documentAst: { ...ast, blocks } }}
            decisionId={decision.id}
            placements={{
              anchorsByPieceId: {},
              drawnAnswerIds: new Set(),
              provisionsByAnchorId: new Map(),
              failures: [],
            }}
          />
        </DecisionReaderProvider>,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      ".reader-apparatus button",
    );
    for (const expanded of [false, true]) {
      if (expanded) {
        act(() => trigger?.click());
      }
      expect(trigger?.getAttribute("aria-expanded")).toBe(String(expanded));
      const fold = container.querySelector(".reader-apparatus");
      expect(fold?.textContent).toContain("Publication information");
      const shown = container.textContent;
      let position = shown.indexOf("Odůvodnění");
      expect(position).toBeGreaterThanOrEqual(0);
      for (const { plainText } of late) {
        expect(fold?.textContent).not.toContain(plainText);
        expect(shown.split(plainText)).toHaveLength(2);
        expect(shown.indexOf(plainText)).toBeGreaterThan(position);
        position = shown.indexOf(plainText);
      }
    }
  } finally {
    act(() => root.unmount());
    container.remove();
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous);
    await GlobalRegistrator.unregister();
  }
});

test("publisher headings and caption information share one translated disclosure across analysis sections", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  try {
    for (const label of ["Case information", "معلومات القضية"]) {
      for (const count of [1, 2, 10, 100]) {
        const blocks = Array.from({ length: count }, (_, index) => [
          {
            type: "heading",
            id: `publisher-heading-${index}`,
            anchorId: `publisher-heading-${index}`,
            role: "publisher-heading",
            level: 2,
            inlines: [{ type: "text", text: `Publisher heading ${index}.` }],
            plainText: `Publisher heading ${index}.`,
          } satisfies DocumentAst["blocks"][number],
          {
            type: "paragraph",
            id: `summary-${index}`,
            anchorId: `summary-${index}`,
            role: index % 2 === 0 ? "syllabus" : "summary",
            inlines: [{ type: "text", text: `Published summary ${index}.` }],
            plainText: `Published summary ${index}.`,
          } satisfies DocumentAst["blocks"][number],
          {
            type: "paragraph",
            id: `caption-${index}`,
            anchorId: `caption-${index}`,
            role: "apparatus",
            inlines: [
              { type: "text", text: `Publisher information ${index}.` },
            ],
            plainText: `Publisher information ${index}.`,
          } satisfies DocumentAst["blocks"][number],
        ]).flat();
        const sectionMap = new Map(
          blocks.map((block) => [
            block.anchorId,
            { cssVar: "--muted", headingId: block.id },
          ]),
        );
        const adapters = {
          ...fakeReaderAdapters,
          messages: {
            ...fakeReaderAdapters.messages,
            "caseLaw.reader.headMatter": label,
          },
        } satisfies DecisionReaderAdapters;
        const markup = renderToStaticMarkup(
          <DecisionReaderProvider adapters={adapters}>
            <DecisionText
              decision={{
                ...decision,
                documentAst: { ...ast, blocks: [...blocks, ...ast.blocks] },
              }}
              decisionId={decision.id}
              placements={{
                anchorsByPieceId: {},
                drawnAnswerIds: new Set(),
                provisionsByAnchorId: new Map(),
                failures: [],
              }}
              sectionMap={sectionMap}
            />
          </DecisionReaderProvider>,
        );
        const document = new DOMParser().parseFromString(markup, "text/html");
        const disclosures = document.querySelectorAll(".reader-apparatus");
        expect(disclosures).toHaveLength(1);
        // The court's separate top-matter disclosure remains independent.
        expect(
          document.querySelectorAll(
            '[data-slot="headnote-block"] [data-slot="collapsible"]',
          ),
        ).toHaveLength(1);
        expect(document.querySelectorAll("details")).toHaveLength(0);
        const disclosure = disclosures[0];
        expect(
          disclosure?.querySelector('[data-slot="collapsible-trigger"]')
            ?.textContent,
        ).toBe(label);
        expect(
          disclosure
            ?.querySelector('[data-slot="collapsible-trigger"]')
            ?.getAttribute("aria-expanded"),
        ).toBe("false");
        const body = disclosure?.querySelector(
          '[data-slot="collapsible-panel"]',
        );
        expect(body?.hasAttribute("hidden")).toBe(true);
        const disclosureText = body?.textContent ?? "";
        for (const block of blocks) {
          if (block.type === "heading" || block.role === "apparatus") {
            expect(disclosureText).toContain(block.plainText);
          } else {
            expect(disclosureText).not.toContain(block.plainText);
          }
          expect(markup.split(block.plainText)).toHaveLength(2);
        }
      }
    }
  } finally {
    await GlobalRegistrator.unregister();
  }
});

test("publisher-summary roles leave footnotes after the decision body", () => {
  for (const role of PUBLISHER_SUMMARY_ROLES) {
    const footnote = {
      type: "paragraph",
      id: "publisher-footnote",
      anchorId: "publisher-footnote",
      role,
      note: { type: "footnote", label: "1" },
      inlines: [{ type: "text", text: "Published footnote." }],
      plainText: "Published footnote.",
    } satisfies DocumentAst["blocks"][number];
    const markup = renderReaderFixture(
      <DecisionText
        decision={{
          ...decision,
          documentAst: { ...ast, blocks: [...ast.blocks, footnote] },
        }}
        decisionId={decision.id}
        placements={{
          anchorsByPieceId: {},
          drawnAnswerIds: new Set(),
          provisionsByAnchorId: new Map(),
          failures: [],
        }}
      />,
    );
    expect(markup).toContain(text);
    expect(markup).toContain(footnote.plainText);
    expect(markup.indexOf(footnote.plainText)).toBeGreaterThan(
      markup.indexOf(text),
    );
  }
});

test("parties and their representatives remain visible together in the caption", () => {
  const captionBlocks = (
    ["parties", "counsel", "parties", "counsel"] as const
  ).map((role, index) => ({
    type: "paragraph",
    id: `participant-${index}`,
    anchorId: `participant-${index}`,
    role,
    inlines: [{ type: "text", text: `Participant ${index}.` }],
    plainText: `Participant ${index}.`,
  }));
  const markup = renderReaderFixture(
    <DecisionText
      decision={{
        ...decision,
        documentAst: { ...ast, blocks: [...captionBlocks, ...ast.blocks] },
      }}
      decisionId={decision.id}
      placements={{
        anchorsByPieceId: {},
        drawnAnswerIds: new Set(),
        provisionsByAnchorId: new Map(),
        failures: [],
      }}
    />,
  );
  expect(markup).not.toContain("reader-apparatus");
  for (const block of captionBlocks) {
    expect(markup).toContain(block.plainText);
  }
});

test("a decision renders numbered anchored text and resolved marks without reading data", () => {
  const renderedCitations: string[] = [];
  const adapters = {
    ...fakeReaderAdapters,
    renderDecisionLink: ({ citation, ...props }) => {
      renderedCitations.push(citation.id);
      expect(citation.decision).toBe(props.decision);
      expect(citation.treatment).toBe(props.treatment);
      expect(props.blockId).toBe("paragraph");
      return fakeReaderAdapters.renderDecisionLink({ citation, ...props });
    },
  } satisfies DecisionReaderAdapters;
  const placements = prepareDecisionTextPlacements({
    adapters,
    blocks: ast.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
    citationAnchors: [
      {
        id: "citation",
        citationText: "1 As 1/2026",
        treatment: "positive",
        decision: {
          id: "cited",
          caseNumberType: "case-number",
          ecli: null,
          caseNumber: "1 As 1/2026",
          court: "Nejvyšší správní soud",
          country: "CZE",
          language: "cs",
          slug: null,
          languageAlternates: [],
          decisionDate: null,
        },
      },
    ],
    provisionAnchors: [
      {
        id: "provision",
        sentenceText: text,
        spanStart: 0,
        reference: {
          section: 90,
          sectionSuffix: null,
          subsection: null,
          letter: null,
          unit: "section",
        },
        target: {
          document: {
            country: "CZE",
            id: "act",
            eli: "eli/act",
            slug: null,
            versionValidFrom: null,
          },
          preview: null,
          windowEnd: { type: "open" },
          payload: {
            documentId: "act",
            eli: "eli/act",
            jurisdiction: "CZE",
            anchorId: "par_90",
            provisionLabel: "§ 90",
            statuteTitle: "Zákon",
            versionValidFrom: null,
            versionCount: 1,
            wording: { type: "on_day", day: "2026-06-01" },
          },
        },
      },
    ],
  });
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={adapters}>
      <DecisionText
        decision={decision}
        decisionId={decision.id}
        isHydrated
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  expect(markup).toContain('id="p-7"');
  expect(markup).toContain('data-anchor="p-7"');
  expect(markup).toContain("48");
  expect(markup).toContain("Odůvodnění");
  expect(markup).toContain('href="#decision-cited"');
  expect(markup).toContain('href="#par_90"');
  expect(markup).toContain('href="https://court.example/decision"');
  expect(placements.failures).toEqual([]);
  expect(renderedCitations).toEqual(["citation"]);
});

test("a citation the corpus could not resolve is marked in the text, not linked", () => {
  const unresolvedText =
    "Soud odkázal na rozhodnutí 9 Afs 3/2019 jiného soudu.";
  const unresolvedAst = {
    ...ast,
    blocks: [
      {
        type: "paragraph",
        id: "unresolved",
        anchorId: "p-1",
        inlines: [{ type: "text", text: unresolvedText }],
        plainText: unresolvedText,
      },
    ],
  } satisfies DocumentAst;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: unresolvedAst.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    citationAnchors: [],
    unresolvedCitationAnchors: [
      { id: "unresolved-citation", citationText: "9 Afs 3/2019" },
    ],
    provisionAnchors: [],
  });
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={fakeReaderAdapters}>
      <DecisionText
        decision={{ ...decision, documentAst: unresolvedAst }}
        decisionId={decision.id}
        isHydrated
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  const mark =
    /<span[^>]*data-unresolved-citation="unresolved-citation"[^>]*>([^<]*)<\/span>/u.exec(
      markup,
    ) ?? panic("The unresolved citation was not marked");
  expect(mark[1]).toBe("9 Afs 3/2019");
  // Marked text with button semantics, never a link to nowhere.
  expect(mark[0]).toContain('role="button"');
  expect(mark[0]).not.toContain("href=");
});

test("a resolved decision link keeps words an unresolved citation also covers", () => {
  const overlapText =
    "Soud odkázal na usnesení 4 Tdo 1323/2020-906 téhož senátu.";
  const overlapAst = {
    ...ast,
    blocks: [
      {
        type: "paragraph",
        id: "overlap",
        anchorId: "p-1",
        inlines: [{ type: "text", text: overlapText }],
        plainText: overlapText,
      },
    ],
  } satisfies DocumentAst;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: overlapAst.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    citationAnchors: [
      {
        id: "resolved",
        citationText: "4 Tdo 1323/2020",
        treatment: "positive",
        decision: {
          id: "cited",
          caseNumberType: "case-number",
          ecli: null,
          caseNumber: "4 Tdo 1323/2020",
          court: "Nejvyšší soud",
          country: "CZE",
          language: "cs",
          slug: null,
          languageAlternates: [],
          decisionDate: null,
        },
      },
    ],
    unresolvedCitationAnchors: [
      { id: "unresolved-longer", citationText: "4 Tdo 1323/2020-906" },
    ],
    provisionAnchors: [],
  });
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={fakeReaderAdapters}>
      <DecisionText
        decision={{ ...decision, documentAst: overlapAst }}
        decisionId={decision.id}
        isHydrated
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  expect(markup).toContain('href="#decision-cited"');
  expect(markup).not.toContain('data-unresolved-citation="unresolved-longer"');
});

test("an unresolved CJEU citation keeps its official CURIA link", () => {
  const cjeuText = "Soudní dvůr ve věci C-106/89 rozhodl jinak.";
  const cjeuAst = {
    ...ast,
    blocks: [
      {
        type: "paragraph",
        id: "cjeu",
        anchorId: "p-1",
        inlines: [{ type: "text", text: cjeuText }],
        plainText: cjeuText,
      },
    ],
  } satisfies DocumentAst;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: cjeuAst.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    citationAnchors: [],
    unresolvedCitationAnchors: [
      { id: "unresolved-cjeu", citationText: "C-106/89" },
    ],
    provisionAnchors: [],
  });
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={fakeReaderAdapters}>
      <DecisionText
        decision={{ ...decision, documentAst: cjeuAst }}
        decisionId={decision.id}
        isHydrated
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  expect(markup).not.toContain('data-unresolved-citation="unresolved-cjeu"');
  expect(markup).toMatch(/href="https:\/\/curia\.europa\.eu[^"]*"/u);
});

const PERMALINK_CORPORA = {
  "case-law": { variant: "case-law" },
  statute: { statuteAnchors: E_SBIRKA_ANCHORS, variant: "statute" },
} as const;

const permalinkFixture = (variant: keyof typeof PERMALINK_CORPORA) =>
  ast.blocks.map((block) => (
    <BlockRenderer
      activeMatchIndex={-1}
      block={block}
      key={block.id}
      rangesByPieceId={{}}
      {...PERMALINK_CORPORA[variant]}
    />
  ));

test("a court's own legal sentences are drawn as chrome with their source, never as passages", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  await using _dom = { [Symbol.asyncDispose]: unregisterDomEnvironment };
  const words = "A synthetic sentence of the court.";
  const render = (
    courtLegalSentences: ReaderDecision["courtLegalSentences"],
  ) => {
    const container = document.createElement("div");
    // safe-html: the reader's own static markup of this test's fixture.
    container.innerHTML = renderReaderFixture(
      <DecisionText
        decision={{ ...decision, courtLegalSentences }}
        decisionId={decision.id}
        isHydrated
        placements={{
          anchorsByPieceId: {},
          drawnAnswerIds: new Set(),
          provisionsByAnchorId: new Map(),
          failures: [],
        }}
      />,
    );
    return container;
  };
  expect(render(undefined).textContent).not.toContain(words);

  const container = render([
    {
      source: { name: "Court index", url: "https://court.example/index" },
      retrievedAt: "2026-12-22T10:00:00.000Z",
      allowsDerivedAi: true,
      sentences: [{ kind: "decision", text: words }],
      keywords: ["synthetic"],
    },
  ]);
  const drawn = [...container.querySelectorAll("p")].filter(
    (element) => element.textContent === words,
  );
  expect(drawn).toHaveLength(1);
  const passage = drawn.at(0);
  expect(passage?.closest("[data-reader-chrome]")).not.toBeNull();
  expect(passage?.closest("[data-anchor]")).toBeNull();
  expect(
    container.querySelector('a[href="https://court.example/index"]'),
  ).not.toBeNull();
});

test("readers without a copy adapter expose no permalink control", () => {
  for (const variant of ["case-law", "statute"] as const) {
    const markup = renderToStaticMarkup(
      <ReaderPresentationProvider
        adapters={{ messages: fakeReaderAdapters.messages }}
      >
        {permalinkFixture(variant)}
      </ReaderPresentationProvider>,
    );
    expect(markup).toContain('data-anchor="h-1"');
    expect(markup).toContain('data-anchor="p-7"');
    expect(markup).toContain("Odůvodnění");
    expect(markup).not.toContain('aria-label="Copy link"');
    expect(markup).not.toContain('href="#h-1"');
    expect(markup).not.toContain('href="#p-7"');
    expect(markup).not.toContain("¶");
  }
});

test("a supplied copy adapter preserves existing permalink markup", () => {
  // Serialized copy controls before the optional adapter: placement and browser href stay exact.
  const anchorClass =
    "text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm px-1 leading-[inherit] no-underline focus-visible:ring-2 focus-visible:outline-none print:hidden opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100";
  const previousControls = [
    `<a aria-label="Copy link" class="${anchorClass} ms-1" data-reader-chrome="" href="#h-1">¶</a>`,
    `<a aria-label="Copy link" class="${anchorClass} absolute end-full top-0 me-1" data-reader-chrome="" href="#p-7">¶</a>`,
  ];
  for (const variant of ["case-law", "statute"] as const) {
    const markup = renderReaderFixture(permalinkFixture(variant));
    expect(
      Array.from(markup.match(/<a aria-label="Copy link"[^>]*>¶<\/a>/gu) ?? []),
    ).toEqual(previousControls);
  }
});

/** A card's quoted runs: whether each is marked cited, and its paragraphs. */
const quotedRuns = (markup: string) =>
  Array.from(
    markup.matchAll(
      /<div(?: class="[^"]*")?( data-cited="")? data-slot="provision-card-quote">(.*?)<\/div>/gu,
    ),
    ([, cited, body = ""]) => ({
      cited: cited !== undefined,
      texts: Array.from(
        body.matchAll(/<p[^>]*>(.*?)<\/p>/gu),
        ([, paragraph]) => paragraph,
      ),
    }),
  );

test("a provision card identifies unavailable parts until its full wording recovers them", () => {
  const provision = (part: string) =>
    ({
      document: {
        country: "CZE",
        eli: "/eli/cz/sb/2012/89",
        id: "act",
        slug: null,
        versionValidFrom: null,
      },
      windowEnd: { type: "open" },
      payload: {
        anchorId: "par_5",
        documentId: "act",
        eli: "/eli/cz/sb/2012/89",
        highlightAnchorId: `par_5-odst_${part}`,
        jurisdiction: "CZE",
        provisionLabel: `§ 5 odst. ${part}`,
        statuteTitle: "Občanský zákoník",
        versionCount: 1,
        wording: { type: "on_day", day: "2026-06-01" },
        versionValidFrom: null,
      },
      preview: null,
    }) satisfies CitedProvisionTarget;
  const available = provision("1");
  const missing = provision("2");
  const wording = {
    anchorId: "par_5",
    blocks: [
      {
        anchorId: "par_5-odst_1",
        id: "part-1",
        text: "Odborná péče se posuzuje podle povolání.",
      },
    ],
    citedAnchorId: "par_5-odst_1",
    documentId: "act",
    heading: null,
    headings: [],
    language: "cs",
  };
  type RenderProvisionOptions = {
    availableWording: typeof wording | null;
    missingWording: typeof wording | null;
    full?: ComponentProps<typeof CitedProvisionExpansion>["full"];
    showsFull?: boolean;
  };
  const render = ({
    availableWording,
    missingWording,
    full = { isPending: false, whole: null },
    showsFull = false,
  }: RenderProvisionOptions) =>
    renderReaderFixture(
      <CitedProvisionExpansion
        citations={[available, missing]}
        full={full}
        onToggleFull={() => undefined}
        showsFull={showsFull}
        wordings={[
          { target: available, wording: availableWording },
          { target: missing, wording: missingWording },
        ]}
      />,
    );
  for (const missingWording of [null, { ...wording, blocks: [] }]) {
    const markup = render({ availableWording: wording, missingWording });
    expect(markup).toContain("Odborná péče se posuzuje podle povolání.");
    expect(markup).toMatch(
      /data-slot="provision-card-unavailable-part"[^>]*><bdi[^>]*>Text of § 5 odst\. 2 is not available<\/bdi>/u,
    );
    expect(markup.indexOf("Odborná péče")).toBeLessThan(
      markup.indexOf("Text of § 5 odst. 2"),
    );
    expect(markup).not.toContain('data-slot="provision-card-unavailable"');
  }
  for (const whole of [null, { ...wording, blocks: [] }]) {
    const markup = render({
      availableWording: wording,
      missingWording: null,
      showsFull: true,
      full: { isPending: false, whole },
    });
    expect(markup).toContain("Odborná péče se posuzuje podle povolání.");
    expect(markup).toContain("Text of § 5 odst. 2 is not available");
    expect(markup).toMatch(
      /data-slot="provision-card-full-unavailable"[^>]*>Text not available<\/span>/u,
    );
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain("Show full provision");
    expect(markup).not.toContain("Show cited part only");
  }
  const fullAvailableBlock = {
    anchorId: "par_5-odst_1",
    id: "full-part-1",
    text: "Odborná péče se posuzuje podle povolání.",
  };
  const fullMissingBlock = {
    anchorId: "par_5-odst_2",
    id: "full-part-2",
    text: "Doplněné znění druhého odstavce.",
  };
  const fullMissingChildBlock = {
    anchorId: "par_5-odst_2-pism_a",
    id: "full-part-2-letter-a",
    text: "Písmeno citovaného druhého odstavce.",
  };
  const uncitedFullBlock = {
    anchorId: "par_5-odst_3",
    id: "full-part-3",
    text: "Necitované znění třetího odstavce.",
  };
  for (const missingWording of [null, { ...wording, blocks: [] }]) {
    const unresolved = render({
      availableWording: wording,
      missingWording,
      showsFull: true,
      full: {
        isPending: false,
        whole: {
          ...wording,
          citedAnchorId: null,
          blocks: [fullAvailableBlock, uncitedFullBlock],
        },
      },
    });
    expect(unresolved).toContain('aria-expanded="true"');
    expect(unresolved).toContain("Show cited part only");
    expect(unresolved).not.toContain(
      'data-slot="provision-card-full-unavailable"',
    );
    expect(unresolved).toContain("Odborná péče se posuzuje podle povolání.");
    expect(unresolved).toContain("Text of § 5 odst. 2 is not available");
    expect(unresolved).toContain('data-slot="provision-card-unavailable-part"');
    expect(quotedRuns(unresolved)).toEqual([
      { cited: true, texts: [fullAvailableBlock.text] },
      { cited: false, texts: [uncitedFullBlock.text] },
    ]);
    const recovered = render({
      availableWording: wording,
      missingWording,
      showsFull: true,
      full: {
        isPending: false,
        whole: {
          ...wording,
          citedAnchorId: null,
          blocks: [
            fullAvailableBlock,
            fullMissingBlock,
            fullMissingChildBlock,
            uncitedFullBlock,
          ],
        },
      },
    });
    expect(recovered).not.toContain(
      'data-slot="provision-card-unavailable-part"',
    );
    expect(recovered).not.toContain("Text of § 5 odst. 2 is not available");
    expect(quotedRuns(recovered)).toEqual([
      {
        cited: true,
        texts: [
          fullAvailableBlock.text,
          fullMissingBlock.text,
          fullMissingChildBlock.text,
        ],
      },
      { cited: false, texts: [uncitedFullBlock.text] },
    ]);
  }
  const allUnavailable = render({
    availableWording: null,
    missingWording: { ...wording, blocks: [] },
  });
  expect(allUnavailable).toContain('data-slot="provision-card-unavailable"');
  expect(allUnavailable).not.toContain(
    'data-slot="provision-card-unavailable-part"',
  );
});

for (const response of ["error", "null", "empty"] as const) {
  test(`an unavailable full provision (${response}) can fold back and retry`, async () => {
    const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
    GlobalRegistrator.register();
    const previousActEnvironment = Reflect.get(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT",
    );
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const citation = {
      document: {
        country: "CZE",
        eli: "/eli/cz/sb/2012/89",
        id: "act",
        slug: null,
        versionValidFrom: null,
      },
      windowEnd: { type: "open" },
      payload: {
        anchorId: "par_5",
        documentId: "act",
        eli: "/eli/cz/sb/2012/89",
        highlightAnchorId: "par_5-odst_1",
        jurisdiction: "CZE",
        provisionLabel: "§ 5 odst. 1",
        statuteTitle: "Občanský zákoník",
        versionCount: 1,
        wording: { type: "on_day", day: "2026-06-01" },
        versionValidFrom: null,
      },
      preview: null,
    } satisfies CitedProvisionTarget;
    const wording = {
      anchorId: "par_5",
      blocks: [
        { anchorId: "par_5-odst_1", id: "part-1", text: "Cited wording." },
      ],
      citedAnchorId: "par_5-odst_1",
      documentId: "act",
      heading: null,
      headings: [],
      language: "cs",
    } satisfies ProvisionPreviewData;
    const requests: ReturnType<
      typeof Promise.withResolvers<ProvisionPreviewData | null>
    >[] = [];
    const readFull = async () => {
      const request = Promise.withResolvers<ProvisionPreviewData | null>();
      requests.push(request);
      return request.promise;
    };
    const toggles: Promise<void>[] = [];
    const Card = () => {
      const [shown, setShown] = useState<"cited" | "full">("cited");
      const [full, setFull] = useState<FullProvisionRead>({
        isPending: false,
        whole: null,
      });
      const toggleFull = async () => {
        if (shown === "full") {
          setShown("cited");
          return;
        }
        setShown("full");
        setFull({ isPending: true, whole: null });
        const result = await Result.tryPromise(readFull);
        setFull({
          isPending: false,
          whole: result.isOk() ? result.value : null,
        });
      };
      // The click handler is synchronous; keep each toggle observable.
      const onToggleFull = () => {
        toggles.push(toggleFull());
      };
      return (
        <DecisionReaderProvider adapters={fakeReaderAdapters}>
          <CitedProvisionExpansion
            citations={[citation]}
            full={full}
            onToggleFull={onToggleFull}
            showsFull={shown === "full"}
            wordings={[{ target: citation, wording }]}
          />
        </DecisionReaderProvider>
      );
    };
    try {
      await act(async () => {
        root.render(<Card />);
      });
      const disclosure =
        [...container.querySelectorAll("button")].find(
          (button) =>
            button.getAttribute("aria-label") ===
            citation.payload.provisionLabel,
        ) ?? panic("Missing provision disclosure");
      await act(async () => {
        disclosure.click();
      });
      expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      const toggle =
        [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Show full provision",
        ) ?? panic("Missing full provision toggle");
      await act(async () => {
        toggle.click();
      });
      expect(requests).toHaveLength(1);
      expect(toggle.getAttribute("aria-disabled")).toBe("true");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(container.textContent).toContain("Cited wording.");
      await act(async () => {
        const request = requests.at(0) ?? panic("Missing full provision read");
        switch (response) {
          case "error":
            request.reject(new DOMException("Read failed", "NetworkError"));
            break;
          case "null":
            request.resolve(null);
            break;
          case "empty":
            request.resolve({ ...wording, blocks: [] });
            break;
          default:
            response satisfies never;
        }
      });
      expect(toggle.hasAttribute("aria-disabled")).toBe(false);
      expect(toggle.textContent).toBe("Show full provision");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(
        container.querySelector('[data-slot="provision-card-full-unavailable"]')
          ?.textContent,
      ).toBe("Text not available");
      await act(async () => {
        toggle.click();
      });
      expect(
        container.querySelector(
          '[data-slot="provision-card-full-unavailable"]',
        ),
      ).toBeNull();
      expect(container.textContent).toContain("Cited wording.");
      expect(toggle.hasAttribute("aria-disabled")).toBe(false);
      expect(requests).toHaveLength(1);
      await act(async () => {
        toggle.click();
      });
      expect(requests).toHaveLength(2);
      expect(toggle.getAttribute("aria-disabled")).toBe("true");
      await act(async () => {
        const retry = requests.at(1) ?? panic("Missing retry read");
        retry.resolve({
          ...wording,
          blocks: [
            ...wording.blocks,
            {
              anchorId: "par_5-odst_2",
              id: "part-2",
              text: "Rest of provision.",
            },
          ],
        });
      });
      expect(toggle.hasAttribute("aria-disabled")).toBe(false);
      expect(toggle.textContent).toBe("Show cited part only");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(container.textContent).toContain("Rest of provision.");
      await Promise.all(toggles);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      if (previousActEnvironment === undefined) {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      } else {
        Reflect.set(
          globalThis,
          "IS_REACT_ACT_ENVIRONMENT",
          previousActEnvironment,
        );
      }
      await GlobalRegistrator.unregister();
    }
  });
}

test("a hover preview scrolls a long provision inside a viewport-bound cap, inline cards keep growing and a margin card shows a note-sized glimpse", async () => {
  const provision = {
    document: {
      country: "CZE",
      eli: "/eli/cz/sb/2012/89",
      id: "act",
      slug: null,
      versionValidFrom: null,
    },
    windowEnd: { type: "open" },
    payload: {
      anchorId: "par_5",
      documentId: "act",
      eli: "/eli/cz/sb/2012/89",
      highlightAnchorId: "par_5",
      jurisdiction: "CZE",
      provisionLabel: "§ 5",
      statuteTitle: "Občanský zákoník",
      versionCount: 1,
      wording: { type: "on_day", day: "2026-06-01" },
      versionValidFrom: null,
    },
    preview: null,
  } satisfies CitedProvisionTarget;
  const lastBlockText = "Poslední odstavec dlouhého ustanovení.";
  const wording = {
    anchorId: "par_5",
    blocks: [
      ...Array.from({ length: 40 }, (_, index) => ({
        anchorId: `par_5-odst_${index + 1}`,
        id: `part-${index + 1}`,
        text: `Odstavec ${index + 1}. ${"Dlouhé znění, které se do náhledu nevejde. ".repeat(12)}`,
      })),
      { anchorId: "par_5-odst_41", id: "part-41", text: lastBlockText },
    ],
    citedAnchorId: null,
    documentId: "act",
    heading: null,
    headings: [],
    language: "cs",
  } satisfies ProvisionPreviewData;
  const wordings = [{ target: provision, wording }];
  const previewMarkup = renderReaderFixture(
    <CitedProvisionPeek provision={provision} wordings={wordings} />,
  );
  const inlineMarkup = renderReaderFixture(
    <CitedProvisionExpansion
      citations={[provision]}
      full={{ isPending: false, whole: null }}
      onToggleFull={() => undefined}
      showsFull={false}
      wordings={wordings}
    />,
  );
  const gutterMarkup = renderReaderFixture(
    <CitedProvisionExpansion
      citations={[provision]}
      full={{ isPending: false, whole: null }}
      onToggleFull={() => undefined}
      placement="gutter"
      showsFull={false}
      wordings={wordings}
    />,
  );
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  try {
    // The peek's body draws the whole wording and leaves bounding it to the
    // peek shell, which scrolls every kind's body inside one cap.
    const preview = new DOMParser().parseFromString(previewMarkup, "text/html");
    const previewWording =
      preview.querySelector('[data-slot="provision-card-wording"]') ??
      panic("Missing preview wording");
    expect(previewWording.textContent).toContain(lastBlockText);
    expect(
      preview.querySelector('[data-slot="scroll-area-viewport"]'),
    ).toBeNull();

    const inline = new DOMParser().parseFromString(inlineMarkup, "text/html");
    const inlineWording =
      inline.querySelector('[data-slot="provision-card-wording"]') ??
      panic("Missing inline wording");
    expect(inlineWording.textContent).toContain(lastBlockText);
    expect(
      inlineWording.closest('[data-slot="scroll-area-viewport"]'),
    ).toBeNull();
    expect(
      inline.querySelector('[data-slot="scroll-area-viewport"]'),
    ).toBeNull();
    expect(inlineWording.classList).toContain("reader-body");

    // The margin is shared by every note on the page, so a folded margin
    // card holds two lines of wording, typeset like the notes beside it.
    const gutter = new DOMParser().parseFromString(gutterMarkup, "text/html");
    const glimpse =
      gutter.querySelector('[data-slot="provision-card-glimpse"]') ??
      panic("Missing folded margin glimpse");
    expect(glimpse.classList).toContain("max-h-[2lh]");
    expect(glimpse.classList).toContain("overflow-hidden");
    const gutterWording =
      glimpse.querySelector('[data-slot="provision-card-wording"]') ??
      panic("Missing margin wording");
    expect(gutterWording.classList).toContain("reader-chrome");
    expect(gutterWording.classList).not.toContain("reader-body");
    expect(gutterWording.classList).toContain(
      "text-[calc(0.75rem*var(--reader-text-scale))]",
    );
  } finally {
    await GlobalRegistrator.unregister();
  }
});

test("EU provisions link to EUR-Lex in every supported citation language without hosted cards", () => {
  expect(
    locateEuProvisionCitations("art. 6 ust. 1 lit. a) rozporządzenia 2016/679"),
  ).toEqual([]);
  const citations = [
    "Article 6(1)(a) of Regulation (EU) 2016/679",
    "čl. 6 odst. 1 písm. a) nařízení (EU) 2016/679",
    "čl. 6 ods. 1 písm. a) nariadenia (EÚ) 2016/679",
    "art. 6 ust. 1 lit. a) rozporządzenia (UE) 2016/679",
    "6. cikk (1) bekezdés a) pont 2016/679/EU rendelet",
    "Artikel 6 Abs. 1 Buchst. a) der Verordnung (EU) 2016/679",
    "Article 6 paragraphe 1 lettre a) du règlement (UE) 2016/679",
  ];
  for (const sentenceText of citations) {
    const citation = locateEuProvisionCitations(sentenceText).at(0);
    expect(citation).toBeDefined();
    if (citation === undefined) {
      throw new TypeError("EU citation fixture was not recognized");
    }
    const href = euProvisionSourceUrl(citation.act.celex, citation.reference);
    expect(href).not.toBeNull();
    if (href === null) {
      throw new TypeError("EU citation fixture has no publisher URL");
    }
    const placements = prepareDecisionTextPlacements({
      adapters: fakeReaderAdapters,
      blocks: [
        {
          id: "eu",
          anchorId: "eu",
          type: "paragraph",
          plainText: sentenceText,
          inlines: [{ type: "text", text: sentenceText }],
        },
      ],
      annotationAnchors: [],
      statuteCitationAnchors: [],
      citationAnchors: [],
      unresolvedCitationAnchors: [],
      provisionAnchors: [],
      externalProvisionAnchors: [
        {
          id: "eu-reference",
          sentenceText,
          spanStart: citation.start,
          reference: citation.reference,
          target: { href },
        },
      ],
    });
    expect(placements.failures).toEqual([]);
    const anchor = placements.anchorsByPieceId["eu"]?.at(0);
    expect(anchor).toBeDefined();
    if (anchor === undefined) {
      throw new TypeError("EU citation fixture was not placed");
    }
    const markup = renderToStaticMarkup(
      anchor.render(sentenceText.slice(anchor.start, anchor.end), {
        isRangeStart: true,
      }),
    );
    expect(markup).toContain(`href="${href.replaceAll("&", "&amp;")}"`);
    expect(markup).toContain('target="_blank"');
    expect(placements.provisionsByAnchorId.size).toBe(0);
  }
});

test("a margin card's ranges are the cited words of its paragraph", () => {
  const sentence = "Podle § 90 a § 91 rozhodl soud.";
  const provision = (section: number) =>
    ({
      id: `provision-${String(section)}`,
      sentenceText: sentence,
      spanStart: sentence.indexOf(`§ ${String(section)}`),
      reference: {
        section,
        sectionSuffix: null,
        subsection: null,
        letter: null,
        unit: "section",
      },
      target: {
        document: {
          country: "CZE",
          id: "act",
          eli: "eli/act",
          slug: null,
          versionValidFrom: null,
        },
        preview: null,
        windowEnd: { type: "open" },
        payload: {
          documentId: "act",
          eli: "eli/act",
          jurisdiction: "CZE",
          anchorId: `par_${String(section)}`,
          provisionLabel: `§ ${String(section)}`,
          statuteTitle: "Zákon",
          versionValidFrom: null,
          versionCount: 1,
          wording: { type: "on_day", day: "2026-06-01" },
        },
      },
    }) satisfies DecisionProvisionAnchor;
  const cards = prepareDecisionProvisionCards({
    blocks: [
      {
        type: "paragraph",
        id: "cited",
        anchorId: "p-9",
        number: 9,
        inlines: [{ type: "text", text: sentence }],
        plainText: sentence,
      },
    ],
    provisionAnchors: [provision(90), provision(91)],
  });
  expect(
    cards.map(({ ranges, startAnchorId }) => [
      startAnchorId,
      ranges.map(({ citationId, end, start }) => [
        citationId,
        sentence.slice(start, end),
      ]),
    ]),
  ).toEqual([
    ["p-9", [["provision-90", "§ 90"]]],
    ["p-9", [["provision-91", "§ 91"]]],
  ]);
});

const HUDOC_DECISION_URL = "https://hudoc.echr.coe.int/eng?i=001-181821";

test.each([
  {
    adapterKey: "coe-echr",
    sourceAttributionUrl: HUDOC_DECISION_URL,
    label: "© ECHR-CEDH",
  },
  {
    adapterKey: "coe-echr",
    sourceAttributionUrl: "https://www.echr.coe.int/documents/181821",
    label: "© ECHR-CEDH",
  },
  {
    adapterKey: "cz-nss",
    sourceAttributionUrl: HUDOC_DECISION_URL,
    label: "hudoc.echr.coe.int",
  },
])(
  "the attribution footer uses the declared source $adapterKey with $sourceAttributionUrl",
  ({ adapterKey, sourceAttributionUrl, label }) => {
    const placements = prepareDecisionTextPlacements({
      adapters: fakeReaderAdapters,
      blocks: ast.blocks,
      annotationAnchors: [],
      statuteCitationAnchors: [],
      unresolvedCitationAnchors: [],
      citationAnchors: [],
      provisionAnchors: [],
    });
    const markup = renderReaderFixture(
      <DecisionText
        decision={{ ...decision, source: { adapterKey }, sourceAttributionUrl }}
        decisionId={decision.id}
        isHydrated
        placements={placements}
      />,
    );
    const footer = markup.slice(markup.indexOf("<footer"));
    expect(footer).toContain(`href="${sourceAttributionUrl}"`);
    expect(footer).toContain(`>${label}</`);
  },
);

test("the footer links every registered licence and localizes the adaptation notice only for adapted text", () => {
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: ast.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
    citationAnchors: [],
    provisionAnchors: [],
  });
  for (const [licence, { label, url }] of Object.entries(SOURCE_LICENCES)) {
    if (!isOwnKey(SOURCE_LICENCES, licence)) {
      panic("Missing licence");
    }
    for (const type of ["adapted", "unmodified"] as const) {
      const sourceAttribution = {
        publisher: "Archiv",
        licence,
        adaptation: { type },
      };
      const markup = renderReaderFixture(
        <DecisionText
          decision={{ ...decision, sourceAttribution }}
          decisionId={decision.id}
          isHydrated
          placements={placements}
        />,
      );
      const footer = markup.slice(markup.indexOf("<footer"));
      expect(footer).toContain(`href="${decision.sourceAttributionUrl}"`);
      expect(footer).toContain("Archiv");
      expect(footer).toContain(`href="${url}"`);
      expect(footer).toContain(label);
      if (licence === "AEBOE-IV.2") {
        expect(footer).toContain('href="https://www.boe.es"');
        expect(footer).toContain(
          type === "adapted" ? "Basado en datos de la" : "Fuente de los datos:",
        );
      }
      expect(
        footer.includes(
          fakeReaderAdapters.messages["caseLaw.reader.searchAdaptation"],
        ),
      ).toBe(type === "adapted");
    }
  }
});

test("a plain publisher credit survives a missing source URL without turning into a link", () => {
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: ast.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
    citationAnchors: [],
    provisionAnchors: [],
  });
  const sourceAttribution = {
    publisher: "Αρχείο",
    licence: null,
    exceptionNote: "CC BY 4.0 does not apply.",
    adaptation: { type: "unmodified" },
  } as const;
  const markup = renderReaderFixture(
    <DecisionText
      decision={{ ...decision, sourceAttribution, sourceAttributionUrl: null }}
      decisionId={decision.id}
      isHydrated
      placements={placements}
    />,
  );
  const footer = markup.slice(markup.indexOf("<footer"));
  expect(footer).toContain(sourceAttribution.publisher);
  expect(footer).toContain(sourceAttribution.exceptionNote);
  expect(footer).not.toContain("href=");
});

test("collection body attribution names its publisher and retrieval date outside quoted text", () => {
  const publication = {
    extent: "unclassified",
    contribution: "body",
    sourceDocumentId: "123",
    sourceUrl: "https://sbirka.nsoud.cz/sbirka/123/",
    retrievedAt: "2026-10-09T12:00:00.000Z",
    source: {
      id: "01900000-0000-7000-8000-000000000001",
      name: "Official collection",
      adapterKey: "cz-ns-sbirka",
      allowsDerivedAi: true,
    },
  } as const;
  const collected = {
    ...decision,
    sourceAttribution: {
      publisher: "Archiv",
      licence: null,
      adaptation: { type: "adapted" },
    },
    bodySource: {
      textSource: "collection",
      source: publication.source,
      sourceUrl: publication.sourceUrl,
      retrievedAt: publication.retrievedAt,
      extent: publication.extent,
      provenance: {
        coverage: "all",
        totalCount: 1,
        omittedCount: 0,
        records: [publication],
      },
    },
  } satisfies ReaderDecision;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: ast.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
    citationAnchors: [],
    provisionAnchors: [],
  });
  const markup = renderReaderFixture(
    <DecisionText
      decision={collected}
      decisionId={collected.id}
      isHydrated
      placements={placements}
    />,
  );
  const footer = markup.slice(markup.indexOf("<footer"));
  expect(footer).toContain('href="https://sbirka.nsoud.cz/sbirka/123/"');
  expect(footer).toContain("Retrieved");
  expect(footer.split("Archiv")).toHaveLength(2);
  expect(footer).toContain(
    fakeReaderAdapters.messages["caseLaw.reader.searchAdaptation"],
  );
  expect(footer).toContain("2026");
  expect(footer).not.toContain("court.example");
  expect(footer).toContain('data-reader-chrome=""');
  expect(footer).not.toContain("data-anchor");
});

test("collection attribution preserves every projected post, partial extent and unknown retrieval dates", () => {
  const source = {
    id: "01900000-0000-7000-8000-000000000001",
    name: "Official collection",
    adapterKey: "cz-ns-sbirka",
    allowsDerivedAi: true,
  };
  const collected = {
    ...decision,
    bodySource: {
      textSource: "collection",
      source,
      sourceUrl: "https://example.test/collection/first",
      retrievedAt: null,
      extent: "section",
      provenance: {
        coverage: "truncated",
        totalCount: 3,
        omittedCount: 1,
        records: [
          {
            extent: "section",
            sectionNumber: 1,
            collectionLabel: "Printed label",
            contribution: "body",
            source,
            sourceDocumentId: "first",
            sourceUrl: "https://example.test/collection/first",
            retrievedAt: null,
          },
          {
            extent: "section",
            sectionNumber: 2,
            collectionLabel: "Printed label",
            contribution: "body",
            source,
            sourceDocumentId: "second",
            sourceUrl: "https://example.test/collection/second",
            retrievedAt: "2026-10-09T12:00:00.000Z",
          },
        ],
      },
    },
  } satisfies ReaderDecision;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: ast.blocks,
    annotationAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
    citationAnchors: [],
    provisionAnchors: [],
  });
  const markup = renderReaderFixture(
    <DecisionText
      decision={collected}
      decisionId={collected.id}
      isHydrated
      placements={placements}
    />,
  );
  const footer = markup.slice(markup.indexOf("<footer"));
  expect(footer).toContain('href="https://example.test/collection/first"');
  expect(footer).toContain('href="https://example.test/collection/second"');
  expect(footer).toContain("completeness is not established");
  expect(footer).toContain("Retrieval date unknown");
  expect(footer).toContain("Omitted publication records: 1 of 3");
  expect(footer).not.toContain("data-anchor");
});

test("a legal sentence the publisher numbered and joined into one text shows one row per sentence, every character kept", async () => {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  try {
    const published =
      "I. Nabídka služby za úplatu je obchodní praktikou.; " +
      "II. Zpoplatnění hovoru je informací podstatnou pro spotřebitele.; " +
      "III. Povinnost podle čl. II odst. 1 směrnice trvá.";
    const plain =
      "Nabídka služby za úplatu je obchodní praktikou podle čl. II.";
    const rowsOf = (legalSentence: string) => {
      const markup = renderToStaticMarkup(
        <DecisionReaderProvider adapters={fakeReaderAdapters}>
          <DecisionText
            decision={{
              ...decision,
              textFields: {
                ...decision.textFields,
                legalSentence: {
                  type: TEXT_FIELD_TYPE.PRESENT,
                  text: legalSentence,
                },
              },
            }}
            decisionId={decision.id}
            placements={{
              anchorsByPieceId: {},
              drawnAnswerIds: new Set(),
              provisionsByAnchorId: new Map(),
              failures: [],
            }}
          />
        </DecisionReaderProvider>,
      );
      const page = new DOMParser().parseFromString(markup, "text/html");
      const block = [...page.querySelectorAll("[data-anchor]")].find(
        (element) => element.textContent.includes(legalSentence.slice(0, 20)),
      );
      return {
        // The block's text, separators included: what a selection counts.
        text: block?.textContent ?? null,
        rows: [...(block?.querySelectorAll(":scope > span.block") ?? [])].map(
          (row) => {
            const visible = row.cloneNode(true);
            if (!(visible instanceof Element)) {
              return panic("A row is an element.");
            }
            for (const hidden of visible.querySelectorAll(".sr-only")) {
              hidden.remove();
            }
            return visible.textContent;
          },
        ),
      };
    };

    expect(rowsOf(published)).toEqual({
      text: published,
      rows: [
        "I. Nabídka služby za úplatu je obchodní praktikou.",
        "II. Zpoplatnění hovoru je informací podstatnou pro spotřebitele.",
        "III. Povinnost podle čl. II odst. 1 směrnice trvá.",
      ],
    });
    // A legal sentence that is not wholly a numbered list stays one paragraph.
    expect(rowsOf(plain)).toEqual({ text: plain, rows: [] });
  } finally {
    await GlobalRegistrator.unregister();
  }
});

describe("the sentence a decision opens with", () => {
  const cited = "Ručení podle § 159 odst. 3 trvá. ";
  const leadOf = (overrides: Partial<ReaderDecision>) => {
    const markup = renderReaderFixture(
      <DecisionText
        decision={{ ...decision, ...overrides }}
        decisionId={decision.id}
        placements={{
          anchorsByPieceId: {},
          drawnAnswerIds: new Set(),
          provisionsByAnchorId: new Map(),
          failures: [],
        }}
      />,
    );
    const start = markup.indexOf('data-slot="headnote-lead-text"');
    const lead = markup.slice(start, markup.indexOf("</p>", start));
    return {
      kept: lead.includes('<span class="whitespace-nowrap">§ 159</span>'),
      size: /data-size="([a-z]+)"/u.exec(
        markup.slice(markup.lastIndexOf("<div", start), start + 80),
      )?.[1],
      // The paragraph's own link is drawn beside its words, not among them.
      text: lead
        .slice(lead.indexOf(">") + 1)
        .replaceAll(/<[^>]+>/gu, "")
        .replace(/^¶/u, ""),
    };
  };
  const asField = (sentence: string) => ({
    textFields: {
      ...decision.textFields,
      legalSentence: { type: TEXT_FIELD_TYPE.PRESENT, text: sentence },
    },
  });
  const asBlock = (sentence: string) => ({
    documentAst: {
      ...ast,
      blocks: [
        {
          type: "paragraph" as const,
          role: "headnotes" as const,
          id: "note",
          anchorId: "note",
          plainText: sentence,
          inlines: [{ type: "text" as const, text: sentence }],
        },
        ...ast.blocks,
      ],
    },
  });
  const asCourtRecord = (sentence: string) => ({
    courtLegalSentences: [
      {
        source: { name: "Court collection", url: null },
        retrievedAt: "2026-01-01",
        allowsDerivedAi: false,
        sentences: [{ kind: "decision" as const, text: sentence }],
        keywords: [],
      },
    ],
  });

  for (const [source, overridesFor] of [
    ["a field", asField],
    ["the decision's own paragraph", asBlock],
    ["a record of the court", asCourtRecord],
  ] as const) {
    test(`from ${source}, it is set by its length and shown whole`, () => {
      const short = cited.trim();
      const long = cited.repeat(12).trim();
      expect(leadOf(overridesFor(short))).toEqual({
        kept: true,
        size: "large",
        text: short,
      });
      expect(leadOf(overridesFor(long))).toEqual({
        kept: true,
        size: "reading",
        text: long,
      });
    });
  }

  describe("a section sign and its number in different markup", () => {
    const sentence = "Ručení podle § 159 odst. 3 trvá.";
    const number = sentence.indexOf("159");
    const draw = ({
      anchors = [],
      inlines = [{ type: "text", text: sentence }],
      ranges = [],
    }: {
      anchors?: TextAnchor[];
      inlines?: Inline[];
      ranges?: ReaderMarkRange[];
    }) => {
      const markup = renderReaderFixture(
        <TextPlaceProvider value="lead">
          <p>
            <InlineContent
              activeMatchIndex={-1}
              storedBlock={undefined}
              anchors={anchors}
              inlines={inlines}
              pieceId="lead"
              ranges={ranges}
            />
          </p>
        </TextPlaceProvider>,
      );
      const start = markup.indexOf('<span class="whitespace-nowrap">');
      // The kept element, up to the tag that closes it.
      let depth = 0;
      let end = start;
      for (const tag of markup.slice(start).matchAll(/<(\/?)span\b[^>]*>/gu)) {
        depth += tag[1] === "/" ? -1 : 1;
        if (depth === 0) {
          end = start + tag.index;
          break;
        }
      }
      const words = (html: string) => html.replaceAll(/<[^>]+>/gu, "");
      return {
        // What may still break inside it is not held.
        kept: words(
          start === -1
            ? ""
            : markup
                .slice(start, end)
                .replaceAll(
                  /<span class="whitespace-normal">[^<]*<\/span>/gu,
                  "",
                ),
        ),
        links: markup.split("<a ").length - 1,
        text: words(markup),
      };
    };
    const link = (start: number, end: number): TextAnchor => ({
      end,
      key: "link",
      render: (children) => <a href="#x">{children}</a>,
      start,
    });

    test.each<[string, Parameters<typeof draw>[0], number]>([
      [
        "a bold number",
        {
          inlines: [
            { type: "text", text: "Ručení podle § " },
            { type: "bold", children: [{ type: "text", text: "159" }] },
            { type: "text", text: " odst. 3 trvá." },
          ],
        },
        0,
      ],
      [
        "bold up to the sign, italics from the number on",
        {
          inlines: [
            {
              type: "bold",
              children: [{ type: "text", text: "Ručení podle § " }],
            },
            {
              type: "italic",
              children: [{ type: "text", text: "159 odst. 3 trvá." }],
            },
          ],
        },
        0,
      ],
      [
        "a link of the source's that stays whole, from the number on",
        {
          inlines: [
            { type: "text", text: "Ručení podle § " },
            {
              type: "link",
              href: "https://example.com/",
              children: [{ type: "text", text: "159 odst. 3" }],
            },
            { type: "text", text: " trvá." },
          ],
        },
        0,
      ],
      [
        "a note over the number alone",
        { anchors: [link(number, number + 3)] },
        1,
      ],
      [
        "a note from the number on",
        { anchors: [link(number, sentence.length)] },
        1,
      ],
      [
        "a match on the number",
        {
          ranges: [
            { end: number + 3, matchIndex: 0, start: number, type: "search" },
          ],
        },
        0,
      ],
    ])(
      "%s stays on the sign's line, in the same words",
      (_case, input, links) => {
        expect(draw(input)).toEqual({ kept: "§ 159", links, text: sentence });
      },
    );
  });

  test("the decision's own text is drawn as before", () => {
    const markup = renderReaderFixture(
      <BlockRenderer
        activeMatchIndex={-1}
        block={{
          type: "paragraph",
          id: "p",
          anchorId: "p",
          plainText: cited,
          inlines: [{ type: "text", text: cited }],
        }}
        rangesByPieceId={{}}
        variant="case-law"
      />,
    );
    expect(markup).not.toContain("whitespace-nowrap");
  });
});

test("an answer across a citation is one keyboard stop, and one only on the citation sits beside it", () => {
  const citation = "1 As 1/2026";
  const citationStart = text.indexOf(citation);
  const answer = {
    blockAnchorId: "p-7",
    color: "sky",
    kind: "highlight",
    style: "underline",
  } as const;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: ast.blocks,
    annotationAnchors: [
      {
        ...answer,
        id: "wide",
        quote: text,
        startOffset: 0,
        endOffset: text.length,
        activationLabel: "Open wide answer",
      },
      {
        ...answer,
        id: "cited",
        quote: "1 As",
        startOffset: citationStart,
        endOffset: citationStart + "1 As".length,
        activationLabel: "Open cited answer",
      },
    ],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
    provisionAnchors: [],
    citationAnchors: [
      {
        id: "citation",
        citationText: citation,
        treatment: "positive",
        decision: {
          id: "cited",
          caseNumberType: "case-number",
          ecli: null,
          caseNumber: citation,
          court: "Nejvyšší správní soud",
          country: "CZE",
          language: "cs",
          slug: null,
          languageAlternates: [],
          decisionDate: null,
        },
      },
    ],
  });
  expect([...placements.drawnAnswerIds].toSorted()).toEqual(["cited", "wide"]);
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={fakeReaderAdapters}>
      <DecisionText
        decision={decision}
        decisionId={decision.id}
        isHydrated
        onAnnotationActivate={() => undefined}
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  const buttons = (label: string) =>
    markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`, "gu")) ??
    [];
  const stops = (label: string) =>
    buttons(label).filter((button) => !button.includes('tabindex="-1"'));
  // The words before and after the citation are both pressable, and the
  // first is the answer's one Tab stop; the citation adds no button for it.
  expect(buttons("Open wide answer").length).toBeGreaterThan(1);
  expect(stops("Open wide answer")).toHaveLength(1);
  // An answer only on the citation's words is opened from beside it.
  expect(buttons("Open cited answer")).toHaveLength(1);
  expect(stops("Open cited answer")).toHaveLength(1);
  // Both are drawn, so neither takes a second stop in the hidden list.
  expect(markup).not.toContain(">Open wide answer");
  expect(markup).not.toContain(">Open cited answer");
});

test("an answer in the folded head matter keeps its control, found by expanding it", () => {
  const info = "Publisher information.";
  const blocks = [
    {
      type: "paragraph",
      id: "caption",
      anchorId: "caption",
      role: "apparatus",
      inlines: [{ type: "text", text: info }],
      plainText: info,
    } satisfies DocumentAst["blocks"][number],
    ...ast.blocks,
  ];
  const answer = {
    id: "apparatus-answer",
    blockAnchorId: "caption",
    quote: info,
    startOffset: 0,
    endOffset: info.length,
    kind: "highlight",
    color: "sky",
    style: "underline",
    activationLabel: "Open head matter answer",
  } as const;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks,
    annotationAnchors: [answer],
    citationAnchors: [],
    provisionAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
  });
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={fakeReaderAdapters}>
      <DecisionText
        annotationAnchors={[answer]}
        decision={{ ...decision, documentAst: { ...ast, blocks } }}
        decisionId={decision.id}
        isHydrated
        onAnnotationActivate={() => undefined}
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  const panel =
    /<div[^>]*data-slot="collapsible-panel"[^>]*>[\s\S]*?Publisher information\./u.exec(
      markup,
    )?.[0] ?? panic("Missing the folded head matter");
  // Folded, not unmounted (the panel is hidden until found): the answer's
  // button is in it, a Tab stop once the reader expands it.
  expect(panel).toMatch(/^<div[^>]*\shidden=/u);
  const button =
    /<button[^>]*aria-label="Open head matter answer"[^>]*>/u.exec(
      panel,
    )?.[0] ?? panic("Missing the answer's button in the folded panel");
  expect(button).not.toContain('tabindex="-1"');
  expect(placements.drawnAnswerIds.has(answer.id)).toBe(true);
});

test("an answer only on a source link's words keeps one control beside the text", () => {
  const words = "selected words";
  const blocks = [
    {
      type: "paragraph",
      id: "linked",
      anchorId: "linked",
      inlines: [
        {
          type: "link",
          href: "https://court.example/decision#reasons",
          children: [{ type: "text", text: words }],
        },
      ],
      plainText: words,
    } satisfies DocumentAst["blocks"][number],
  ];
  const answer = {
    id: "linked-answer",
    kind: "highlight",
    blockAnchorId: "linked",
    quote: words,
    startOffset: 0,
    endOffset: words.length,
    color: "sky",
    style: "underline",
    activationLabel: "Open linked answer",
  } as const;
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks,
    annotationAnchors: [answer],
    citationAnchors: [],
    provisionAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
  });
  expect(placements.drawnAnswerIds.has(answer.id)).toBe(false);
  const markup = renderReaderFixture(
    <DecisionText
      annotationAnchors={[answer]}
      decision={{ ...decision, documentAst: { ...ast, blocks } }}
      decisionId={decision.id}
      isHydrated
      onAnnotationActivate={() => undefined}
      placements={placements}
    />,
  );
  expect(markup).toContain('href="https://court.example/decision#reasons"');
  const controls = markup.match(/<button[^>]*Open linked answer[^>]*>/gu) ?? [];
  expect(controls).toHaveLength(1);
  expect(controls[0]).not.toContain('tabindex="-1"');
});

test("an answer with words in both folded head matter and the body takes its stop in the body", () => {
  const info = "Publisher information.";
  const blocks = [
    {
      type: "paragraph",
      id: "caption",
      anchorId: "caption",
      role: "apparatus",
      inlines: [{ type: "text", text: info }],
      plainText: info,
    } satisfies DocumentAst["blocks"][number],
    ...ast.blocks,
  ];
  const span = {
    id: "split-answer",
    kind: "highlight",
    color: "sky",
    style: "underline",
    activationLabel: "Open split answer",
  } as const;
  const answers = [
    {
      ...span,
      blockAnchorId: "caption",
      quote: info,
      startOffset: 0,
      endOffset: info.length,
    },
    {
      ...span,
      blockAnchorId: "p-7",
      quote: "Soud",
      startOffset: 0,
      endOffset: 4,
    },
  ];
  const markup = renderReaderFixture(
    <DecisionText
      annotationAnchors={answers}
      decision={{ ...decision, documentAst: { ...ast, blocks } }}
      decisionId={decision.id}
      isHydrated
      onAnnotationActivate={() => undefined}
      placements={prepareDecisionTextPlacements({
        adapters: fakeReaderAdapters,
        blocks,
        annotationAnchors: answers,
        citationAnchors: [],
        provisionAnchors: [],
        statuteCitationAnchors: [],
        unresolvedCitationAnchors: [],
      })}
    />,
  );
  const panel =
    /<div[^>]*data-slot="collapsible-panel"[^>]*>[\s\S]*?Publisher information\./u.exec(
      markup,
    )?.[0] ?? panic("Missing the folded head matter");
  const folded =
    /<button[^>]*aria-label="Open split answer"[^>]*>/u.exec(panel)?.[0] ??
    panic("Missing the answer's button in the folded panel");
  expect(folded).toContain('tabindex="-1"');
  const stops = (
    markup.match(/<button[^>]*aria-label="Open split answer"[^>]*>/gu) ?? []
  ).filter((button) => !button.includes('tabindex="-1"'));
  expect(stops).toHaveLength(1);
  expect(panel).not.toContain(stops[0] ?? panic("Missing the body stop"));
});

test("an answer the text does not draw is named by its words without repeating them in the article", () => {
  const quote = "rozhodnutí 1 As 1/2026";
  const answer = {
    id: "listed-answer",
    blockAnchorId: "p-7",
    quote,
    startOffset: text.indexOf(quote),
    endOffset: text.indexOf(quote) + quote.length,
    kind: "highlight",
    color: "sky",
    style: "underline",
    activationLabel: "Open listed answer",
  } as const;
  // Placed without the answer, so the text draws none and the hidden list
  // is its only control.
  const placements = prepareDecisionTextPlacements({
    adapters: fakeReaderAdapters,
    blocks: ast.blocks,
    annotationAnchors: [],
    citationAnchors: [],
    provisionAnchors: [],
    statuteCitationAnchors: [],
    unresolvedCitationAnchors: [],
  });
  const markup = renderToStaticMarkup(
    <DecisionReaderProvider adapters={fakeReaderAdapters}>
      <DecisionText
        annotationAnchors={[answer]}
        decision={decision}
        decisionId={decision.id}
        isHydrated
        onAnnotationActivate={() => undefined}
        placements={placements}
      />
    </DecisionReaderProvider>,
  );
  expect(placements.drawnAnswerIds.has(answer.id)).toBe(false);
  const article =
    /<article[\s\S]*<\/article>/u.exec(markup)?.[0] ??
    panic("Missing the decision article");
  const button =
    /<button[^>]*aria-label="Open listed answer: “rozhodnutí 1 As 1\/2026”"[^>]*>([\s\S]*?)<\/button>/u.exec(
      article,
    ) ?? panic("Missing the listed answer's named button");
  expect(button[1]?.replaceAll(/<[^>]+>/gu, "")).toBe("Open listed answer");
  const articleText = article.replaceAll(/<[^>]+>/gu, "");
  expect(articleText.split(quote)).toHaveLength(2);
});
