import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";

import type { PublicCountry } from "@stll/api-contract/public-country-capability";
import { composeCourtListenerText } from "@stll/case-law-parsers/courtlistener/compose";
import { opinionRow } from "@stll/case-law-parsers/courtlistener/opinion-row.fixtures";
import type { Block } from "@stll/legal-ast/document-ast";
import { section72aSubsection1Blocks } from "@stll/legal-ast/fixtures/cz-141-1961-section-72a";
import { section128Subsection2Blocks } from "@stll/legal-ast/fixtures/sk-300-2005-section-128";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import {
  E_SBIRKA_ANCHORS,
  SLOV_LEX_ANCHORS,
} from "@stll/legal-ast/statute-anchor-scheme";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";

import type {
  CitedProvisionTarget,
  ProvisionPreviewData,
} from "./reader-types";
// The portal needs the DOM before React and the tooltip load.
GlobalRegistrator.register();
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { fakeReaderAdapters } = await import("../tests/reader-adapters");
const { CitedProvisionExpansion, CitedProvisionPeek } =
  await import("./cited-provision");
const { BlockRenderer, documentTargets, ReaderDocumentTargets } =
  await import("./document-ast-text");
const { DecisionReaderProvider } = await import("./reader-adapters");
const { SourceLinkPolicyProvider } = await import("./source-link-policy");

const CZECH_JURISDICTION = "CZE" satisfies PublicCountry;
const SLOVAK_JURISDICTION = "SVK" satisfies PublicCountry;

const citation = {
  document: {
    country: CZECH_JURISDICTION.toLowerCase(),
    eli: "/eli/cz/sb/1961/141",
    id: "act",
    slug: null,
    versionValidFrom: "2026-01-01",
  },
  windowEnd: { type: "open" },
  payload: {
    anchorId: "par_72a",
    documentId: "act",
    eli: "/eli/cz/sb/1961/141",
    highlightAnchorId: "par_72a-odst_1",
    jurisdiction: CZECH_JURISDICTION,
    provisionLabel: "§ 72a odst. 1",
    statuteTitle: "141/1961 Sb., o trestním řízení soudním (trestní řád)",
    versionCount: 1,
    wording: { type: "on_day", day: "2026-06-01" },
    versionValidFrom: "2026-01-01",
  },
  preview: null,
} satisfies CitedProvisionTarget;

const wording = {
  anchorId: "par_72a",
  blocks: section72aSubsection1Blocks,
  citedAnchorId: "par_72a-odst_1",
  documentId: "act",
  heading: null,
  headings: [],
  language: "cs",
} satisfies ProvisionPreviewData;

const wordings = [{ target: citation, wording }];

const slovakCitation = {
  document: {
    country: SLOVAK_JURISDICTION,
    eli: "/eli/sk/zz/2005/300",
    id: "sk-act",
    slug: null,
    versionValidFrom: "2026-08-18",
  },
  windowEnd: { type: "open" },
  payload: {
    anchorId: "paragraf-128",
    documentId: "sk-act",
    eli: "/eli/sk/zz/2005/300",
    highlightAnchorId: "paragraf-128.odsek-2",
    jurisdiction: SLOVAK_JURISDICTION,
    provisionLabel: "§ 128 ods. 2",
    statuteTitle: "300/2005 Z. z., Trestný zákon",
    versionCount: 1,
    wording: { type: "on_day", day: "2026-06-01" },
    versionValidFrom: "2026-08-18",
  },
  preview: null,
} satisfies CitedProvisionTarget;

const slovakWording = {
  anchorId: "paragraf-128",
  blocks: section128Subsection2Blocks.map(({ anchorId, id, plainText }) => ({
    anchorId,
    id,
    text: plainText,
  })),
  citedAnchorId: "paragraf-128.odsek-2",
  documentId: "sk-act",
  heading: null,
  headings: [],
  language: "sk",
} satisfies ProvisionPreviewData;

const LETTERS = ["a) ", "b) ", "c) ", "d) "];

const paragraphClasses = (root: Element) =>
  [...root.querySelectorAll("p")].map((paragraph) => paragraph.className);

const listMarkers = (root: Element) =>
  [...root.querySelectorAll(".reader-list-marker")].map(
    (marker) => marker.textContent,
  );

const mount = async (children: ReactNode) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <DecisionReaderProvider adapters={fakeReaderAdapters}>
        {children}
      </DecisionReaderProvider>,
    );
  });
  return container;
};

const openCard = async (container: HTMLElement) => {
  const card =
    container.querySelector<HTMLElement>('[data-slot="provision-card"]') ??
    panic("Missing provision card");
  await act(async () => {
    (
      card.querySelector<HTMLButtonElement>(
        '[data-slot="provision-card-trigger"]',
      ) ?? panic("Missing provision disclosure")
    ).click();
  });
  return card;
};

const wordingOf = (surface: Element) => {
  const all = surface.querySelectorAll('[data-slot="provision-card-wording"]');
  expect(all).toHaveLength(1);
  return all.item(0);
};

/** A provision drawn as one quotation, its letters hanging under the lead-in. */
const expectOneStructuredQuote = (surface: Element) => {
  const quoted = wordingOf(surface);
  for (const token of LEGAL_TEXT_CLASS_NAME.split(" ")) {
    expect([...quoted.classList]).toContain(token);
  }
  expect([...quoted.classList]).toContain("hyphens-manual");
  expect([...quoted.classList]).toContain("wrap-anywhere");
  expect(
    quoted.querySelectorAll('[data-slot="provision-card-quote"]'),
  ).toHaveLength(1);
  // The card frames the quotation; nothing inside draws a bar of its own.
  expect(quoted.querySelectorAll("[data-cited]")).toHaveLength(0);
  expect(quoted.querySelector('[class*="border-s"]')).toBeNull();
  // Quoted wording never claims the citing reader's anchors.
  expect(quoted.querySelector("[data-anchor], [id]")).toBeNull();

  const paragraphs = [...quoted.querySelectorAll("p")];
  expect(paragraphs.map((paragraph) => paragraph.textContent)).toEqual(
    section72aSubsection1Blocks.map(({ text }) => text),
  );
  const [leadIn, ...letters] = paragraphs;
  expect(leadIn?.classList.contains("reader-list-hang")).toBe(false);
  expect(leadIn?.querySelector(".reader-list-marker")).toBeNull();
  for (const letter of letters) {
    expect(letter.classList).toContain("reader-list-hang");
    expect(letter.classList).toContain("ms-4");
  }
  expect(
    letters.map(
      (letter) =>
        letter.firstElementChild?.matches(".reader-list-marker") &&
        letter.firstElementChild.textContent,
    ),
  ).toEqual(LETTERS);
  return paragraphs;
};

describe("decision text and cited provisions", () => {
  afterAll(async () => {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  });
  test("says what is missing around a quoted provision before its wording", async () => {
    const reader = await mount(
      <CitedProvisionExpansion
        citations={[citation]}
        full={{ isPending: false, whole: null }}
        onToggleFull={() => undefined}
        placement="inline"
        showsFull={false}
        wordings={[
          {
            target: citation,
            wording: {
              ...wording,
              otherGaps: [{ kind: "most-of-act", anchorId: "act" }],
            },
          },
        ]}
      />,
    );
    const card = await openCard(reader);
    const said = [...card.querySelectorAll('[data-slot="gap-around"]')];
    expect(said).toHaveLength(1);
    const drawn = [
      ...card.querySelectorAll<HTMLElement>(
        '[data-slot="gap-around"], [data-slot="provision-card-quote"]',
      ),
    ].map((part) => part.dataset["slot"]);
    expect(drawn).toEqual(["gap-around", "provision-card-quote"]);
  });
  test("a column note previews, opens and returns to its call", async () => {
    const body =
      "The carrier delivered the timber to the wharf on the third day, and the consignee signed for it without protest.";
    const note =
      "The bill was amended twice before trial. Neither amendment changes the agreed price of the timber.";
    const result = composeCourtListenerText([
      {
        type: "020lead",
        row: opinionRow(
          {
            xml_harvard: `<opinion><p>${body}</p></opinion>`,
            html_columbia: `<p>${body}<a href="#fn1">1</a></p><div class="footnote" id="fn1"><p>${note}</p></div>`,
          },
          "123",
        ),
      },
    ]);
    const edition = result.status === "parsed" && result.furtherEditions?.at(0);
    if (!edition) {
      panic("Missing printing");
    }
    const reader = await mount(
      <article>
        <ReaderDocumentTargets value={documentTargets(edition.blocks)}>
          {edition.blocks.map((block) => (
            <BlockRenderer
              key={block.id}
              variant="case-law"
              block={block}
              activeMatchIndex={-1}
              rangesByPieceId={{}}
              noteBackJumpTo={block.anchorId}
            />
          ))}
        </ReaderDocumentTargets>
      </article>,
    );
    const call =
      reader.querySelector<HTMLAnchorElement>("a.reader-note-ref") ??
      panic("Missing call");
    const target =
      document.querySelector(`[id="${call.hash.slice(1)}"]`) ??
      panic("Missing note");
    expect(edition.sourceRowId).toBe("123-html-columbia");
    await act(async () => call.focus());
    expect(
      document.querySelector('[data-slot="tooltip-popup"]')?.textContent,
    ).toContain(note);
    await act(async () => call.click());
    expect(document.activeElement === target).toBe(true);
    const back =
      target.querySelector<HTMLButtonElement>(".reader-note-back button") ??
      panic("Missing return");
    await act(async () => back.click());
    expect(document.activeElement === call).toBe(true);
  });

  test("missing words are named in the quoted wording, and never by a link to the decision's publisher", async () => {
    const before = "The fee is ";
    const container = await mount(
      <SourceLinkPolicyProvider urls={["https://courts.example.gov/1"]}>
        <CitedProvisionExpansion
          citations={[citation]}
          full={{ isPending: false, whole: null }}
          onToggleFull={() => undefined}
          placement="inline"
          showsFull={false}
          wordings={[
            {
              target: citation,
              wording: {
                ...wording,
                blocks: [
                  {
                    anchorId: "par_72a-odst_1",
                    id: "b1",
                    text: `${before}${OBJECT_SIGN} a day.`,
                    gaps: [
                      {
                        kind: "separate-file",
                        at: before.length,
                        file: "https://files.example.gov/fee.pdf",
                      },
                    ],
                  },
                ],
              },
            },
          ]}
        />
      </SourceLinkPolicyProvider>,
    );
    const quoted = wordingOf(await openCard(container));

    expect(
      quoted.querySelector("[data-reader-gap] [data-reader-chrome]")
        ?.textContent,
    ).toBe(" [Separate file] ");
    expect(quoted.querySelector("a")).toBeNull();
  });

  for (const placement of ["inline", "gutter"] as const) {
    test(`${placement} wording and independent actions do not activate the disclosure`, async () => {
      let fullRequests = 0;
      const container = await mount(
        <CitedProvisionExpansion
          citations={[citation]}
          full={{ isPending: false, whole: null }}
          onToggleFull={() => {
            fullRequests++;
          }}
          placement={placement}
          showsFull={false}
          wordings={wordings}
        />,
      );
      const card = await openCard(container);
      const trigger =
        card.querySelector<HTMLButtonElement>(
          '[data-slot="provision-card-trigger"]',
        ) ?? panic("Missing disclosure");
      expect(card.hasAttribute("role")).toBe(false);
      expect(card.hasAttribute("tabindex")).toBe(false);
      expect(trigger.tagName).toBe("BUTTON");
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const contentId =
        trigger.getAttribute("aria-controls") ??
        panic("Missing disclosure target");
      expect(card.querySelector(`[id="${contentId}"]`)).not.toBeNull();
      const paragraph =
        wordingOf(card).querySelector("p") ?? panic("Missing wording");
      await act(async () => {
        paragraph.click();
      });
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const fullToggle =
        [...card.querySelectorAll("button")].find(
          (button) =>
            button !== trigger && button.hasAttribute("aria-expanded"),
        ) ?? panic("Missing full wording action");
      await act(async () => {
        fullToggle.click();
      });
      expect(fullRequests).toBe(1);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      for (const action of card.querySelectorAll<HTMLElement>(
        "[data-peek-action]",
      )) {
        expect(trigger.contains(action)).toBe(false);
      }
      expect(wordingOf(card).querySelector("p") === paragraph).toBe(true);
      await act(async () => {
        trigger.click();
      });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(wordingOf(card).querySelector("p")?.textContent).toBe(
        paragraph.textContent,
      );
    });
  }

  test.each([
    [
      "2027-01-01",
      "from 2026-01-01, stated until 2026-12-31",
      "from 2026-03-01, stated until 2026-12-31",
    ],
    [
      "2026-03-01",
      "from 2026-01-01, stated until 2026-02-28",
      "not known if in force from 2026-03-01",
    ],
    [
      "2026-01-01",
      "not known if in force from 2026-01-01",
      "not known if in force from 2026-03-01",
    ],
    [
      "2025-12-31",
      "not known if in force from 2026-01-01",
      "not known if in force from 2026-03-01",
    ],
  ])(
    "the cited act and its printed wording each read a limit before %s from their own start",
    async (on, actLabel, wordingLabel) => {
      const target = {
        ...citation,
        windowEnd: { type: "stated-until", on },
      } satisfies CitedProvisionTarget;
      const preview = {
        ...wording,
        wordingOnDay: {
          status: "undetermined",
          reason: "wording_date_unknown",
          printed: [
            {
              anchorId: wording.anchorId,
              type: "from",
              date: "2026-03-01",
              blockId: wording.blocks[0].id,
            },
          ],
        },
      } satisfies ProvisionPreviewData;
      const container = await mount(
        <CitedProvisionExpansion
          citations={[target]}
          full={{ isPending: false, whole: null }}
          onToggleFull={() => undefined}
          showsFull={false}
          wordings={[{ target, wording: preview }]}
        />,
      );
      const card = await openCard(container);
      expect(card.textContent).toContain(actLabel);
      expect(wordingOf(card).textContent).toContain(wordingLabel);
      expect(card.textContent).not.toContain("in force since");
    },
  );

  test("the hover preview quotes a paragraph and its letters as one unit", async () => {
    const container = await mount(
      <CitedProvisionPeek provision={citation} wordings={wordings} />,
    );
    expectOneStructuredQuote(container);
  });

  test("an inline card quotes it as one unit once opened", async () => {
    const container = await mount(
      <CitedProvisionExpansion
        citations={[citation]}
        full={{ isPending: false, whole: null }}
        onToggleFull={() => undefined}
        showsFull={false}
        wordings={wordings}
      />,
    );
    expectOneStructuredQuote(await openCard(container));
  });

  test("a folded margin card glimpses the lead-in alone, an opened one the whole unit", async () => {
    const container = await mount(
      <CitedProvisionExpansion
        citations={[citation]}
        full={{ isPending: false, whole: null }}
        onToggleFull={() => undefined}
        placement="gutter"
        showsFull={false}
        wordings={wordings}
      />,
    );
    const glimpse =
      container.querySelector('[data-slot="provision-card-glimpse"]') ??
      panic("Missing folded margin glimpse");
    expect(
      [...wordingOf(glimpse).querySelectorAll("p")].map((p) => p.textContent),
    ).toEqual([section72aSubsection1Blocks[0].text]);

    const card = await openCard(container);
    expect(
      card.querySelector('[data-slot="provision-card-glimpse"]'),
    ).toBeNull();
    expectOneStructuredQuote(card);
  });

  test("beside the rest of the provision, the cited paragraph and its letters share one mark", async () => {
    const rest = {
      anchorId: "par_72a-odst_2",
      id: "par_72a-odst_2",
      text: "(2) Další odstavec.",
    };
    const container = await mount(
      <CitedProvisionExpansion
        citations={[citation]}
        full={{
          isPending: false,
          whole: {
            ...wording,
            blocks: [...section72aSubsection1Blocks, rest],
            citedAnchorId: null,
          },
        }}
        onToggleFull={() => undefined}
        showsFull
        wordings={wordings}
      />,
    );
    const quoted = wordingOf(await openCard(container));
    const quotes = [
      ...quoted.querySelectorAll<HTMLElement>(
        '[data-slot="provision-card-quote"]',
      ),
    ];
    expect(
      quotes.map((quote) => ({
        cited: Object.hasOwn(quote.dataset, "cited"),
        texts: [...quote.querySelectorAll("p")].map((p) => p.textContent),
      })),
    ).toEqual([
      {
        cited: true,
        texts: section72aSubsection1Blocks.map(({ text }) => text),
      },
      { cited: false, texts: [rest.text] },
    ]);
    expect(quoted.querySelectorAll('[class*="border-s"]')).toHaveLength(1);
  });

  test("the statute reader sets the same provision with the card's paragraph classes", async () => {
    // Stored as the statute's own blocks are: no list depth, only anchors.
    const stored = section72aSubsection1Blocks.map(
      ({ anchorId, id, text }): Block => ({
        anchorId,
        id,
        inlines: [{ text, type: "text" }],
        plainText: text,
        type: "paragraph",
      }),
    );
    const reader = await mount(
      <article>
        {stored.map((block) => (
          <BlockRenderer
            activeMatchIndex={-1}
            block={block}
            key={block.id}
            rangesByPieceId={{}}
            statuteAnchors={E_SBIRKA_ANCHORS}
            variant="statute"
          />
        ))}
      </article>,
    );
    const card = await mount(
      <CitedProvisionPeek provision={citation} wordings={wordings} />,
    );
    expect(paragraphClasses(reader)).toEqual(paragraphClasses(wordingOf(card)));
    expect(listMarkers(reader)).toEqual(LETTERS);
  });

  test("a Slovak provision nests and hangs its letters in the reader and the card alike", async () => {
    const reader = await mount(
      <article>
        {section128Subsection2Blocks.map((block) => (
          <BlockRenderer
            activeMatchIndex={-1}
            anchorPresentation="embedded"
            block={block}
            key={block.id}
            rangesByPieceId={{}}
            statuteAnchors={SLOV_LEX_ANCHORS}
            variant="statute"
          />
        ))}
      </article>,
    );
    const card = await mount(
      <CitedProvisionPeek
        provision={slovakCitation}
        wordings={[{ target: slovakCitation, wording: slovakWording }]}
      />,
    );
    const paragraphs = [...reader.querySelectorAll("p")];
    // The designator stored as its own run hangs, and the text reads as stored.
    expect(paragraphs.map((paragraph) => paragraph.textContent)).toEqual(
      section128Subsection2Blocks.map(({ plainText }) => plainText),
    );
    expect(listMarkers(reader)).toEqual(LETTERS);
    expect(
      paragraphs.map((paragraph) => ({
        hangs: paragraph.classList.contains("reader-list-hang"),
        indented: paragraph.classList.contains("ms-4"),
      })),
    ).toEqual([
      { hangs: false, indented: false },
      { hangs: true, indented: true },
      { hangs: true, indented: true },
      { hangs: true, indented: true },
      { hangs: true, indented: true },
      // The tail closes the lead-in's sentence, under the lead-in.
      { hangs: false, indented: false },
    ]);
    expect(paragraphClasses(reader)).toEqual(paragraphClasses(wordingOf(card)));
    expect(listMarkers(wordingOf(card))).toEqual(LETTERS);
  });
});
