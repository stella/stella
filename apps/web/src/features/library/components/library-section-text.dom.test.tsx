import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { plainTextOf } = await import("@stll/legal-ast/document-ast");
const { LibrarySectionText } = await import("./library-section-text");
const { cleanSelectionText } =
  await import("@/components/legal-reader/annotations/reader-copy-text.logic");
const { selectionAnchorsFrom } =
  await import("@/components/legal-reader/annotations/selection-anchor");
const { assertProperty } = await import("@stll/property-testing");

afterEach(async () => {
  mock.restore();
  await act(async () => cleanup());
});
afterAll(async () => await unregisterDomEnvironment());

const text = (value: string) => ({ type: "text" as const, text: value });
const paragraph = (id: string, inlines: Inline[]) => ({
  type: "paragraph" as const,
  id,
  anchorId: id,
  inlines,
  plainText: plainTextOf(inlines),
});
const note = (noteId: string) => ({
  kind: "footnote" as const,
  label: "1",
  noteId,
  blocks: ["Opening.", "Continuation."].map((body, index) => ({
    ...paragraph(`${noteId}-p${String(index)}`, [text(body)]),
    note: { type: "footnote" as const, label: "1", noteId },
  })),
});

const renderBook = (
  inlines: Inline[],
  notes: ComponentProps<typeof LibrarySectionText>["notes"],
  pageBlocks: Block[] = [],
) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          <TooltipProvider delay={0}>
            <article>
              <LibrarySectionText
                activeMatchIndex={0}
                blocks={[paragraph("body", inlines), ...pageBlocks]}
                notes={notes}
                rangesByPieceId={{
                  body: [{ type: "search", start: 3, end: 4, matchIndex: 0 }],
                }}
              />
            </article>
          </TooltipProvider>
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

const superscript: Inline = { type: "superscript", children: [text("[1]")] };

test("stored superscripts preview the entire note, keep search offsets and return to the exact reference", async () => {
  const view = renderBook(
    [superscript, text("X"), { type: "bold", children: [superscript] }],
    [note("fn:9")],
  );
  const links = view.getAllByRole("link", { name: "[1]" });
  expect(links).toHaveLength(2);
  const second = links.at(1) ?? panic("Missing repeat reference");
  expect(second.getAttribute("href")).toBe("#fn:9-p0");
  expect(
    view.container.querySelector('[data-reader-match-index="0"]')?.textContent,
  ).toBe("X");
  expect(view.container.querySelectorAll(".reader-note-label")).toHaveLength(1);
  const target =
    view.container.querySelector('[data-anchor="fn:9-p0"]') ??
    panic("Missing note");
  const back = view.getByRole("button", { name: messages.common.back });
  expect(back.closest("[data-anchor]")?.id).toBe("fn:9-p1");
  const jump = spyOn(target, "scrollIntoView");
  const returnJump = spyOn(second, "scrollIntoView");
  await act(async () => second.focus());
  expect(
    document.querySelector('[data-slot="tooltip-popup"]')?.textContent,
  ).toBe("Opening. Continuation.");
  await act(async () => second.click());
  expect(jump).toHaveBeenCalledTimes(1);
  expect(document.activeElement === target).toBe(true);
  expect(target.matches("[data-highlight]")).toBe(true);
  await act(async () => back.click());
  expect(returnJump).toHaveBeenCalledTimes(1);
  expect(document.activeElement === second).toBe(true);
  expect(second.closest("[data-anchor]")?.matches("[data-highlight]")).toBe(
    true,
  );
});

test("duplicate labels do not turn an ambiguous superscript into a jump", () => {
  const view = renderBook([superscript], [note("fn:9"), note("fn:10")]);
  expect(view.queryByRole("link", { name: "[1]" })).toBeNull();
  expect(view.container.querySelector("sup")?.textContent).toBe("[1]");
});

test("an explicit PDF reference jumps to a note in page order and back", async () => {
  const view = renderBook(
    [text("See"), { type: "link", href: "#b-4", children: [text("1")] }],
    [],
    [
      {
        ...paragraph("b-4", [text("1 Printed note.")]),
        note: { type: "footnote", label: "1", noteId: "b-4" },
      },
    ],
  );
  const link = view.getByRole("link", { name: "1" });
  await act(async () => link.click());
  expect(document.activeElement?.id).toBe("b-4");
  expect(view.container.querySelector(".reader-note-label")).toBeNull();
  const back = view.getByRole("button", { name: messages.common.back });
  await act(async () => back.click());
  expect(document.activeElement === link).toBe(true);
});

const link = (target: string, label: string): Inline => ({
  type: "link",
  href: `#${target}`,
  children: [text(label)],
});

const selectBlock = (container: HTMLElement, id: string) => {
  const block =
    container.querySelector(`[data-anchor="${id}"]`) ??
    panic("Missing paragraph");
  const range = document.createRange();
  range.selectNodeContents(block);
  return range;
};

test("a German headnote copies the margin number and jumps to its paragraph", async () => {
  const view = renderBook(
    [text("Urteil")],
    [],
    [
      {
        ...paragraph("head", [
          text("Zur Frist siehe Rn. "),
          link("margin", "1"),
        ]),
        role: "headnotes",
      },
      { ...paragraph("margin", [text("Die Frist beginnt.")]), number: 1 },
    ],
  );
  expect(cleanSelectionText(selectBlock(view.container, "head"))).toBe(
    "Zur Frist siehe Rn. 1",
  );
  const jump = view.getByRole("link", { name: "1" });
  expect(jump.matches(".underline")).toBe(true);
  const target =
    view.container.querySelector("#margin") ?? panic("Missing margin");
  const scroll = spyOn(target, "scrollIntoView");
  await act(async () => jump.click());
  expect(scroll).toHaveBeenCalledWith({ behavior: "instant", block: "center" });
  expect(target.matches("[data-highlight]")).toBe(true);
  expect(document.activeElement === target).toBe(true);
});

const sentence = [
  text("(viz body "),
  link("p62", "[62]"),
  text(" a "),
  link("_Ref239331992", "[63]"),
  text(" tohoto rozsudku)"),
];

test("Czech paragraph references copy both resolved and missing numbers at their saved offsets", () => {
  const { container } = renderBook(
    sentence,
    [],
    [paragraph("p62", [text("Výrok.")])],
  );
  const range = selectBlock(container, "body");
  const words = "(viz body [62] a [63] tohoto rozsudku)";
  expect(cleanSelectionText(range)).toBe(words);
  expect(container.querySelector('a[href="#p62"]')?.textContent).toBe("[62]");
  expect(container.querySelector('a[href="#_Ref239331992"]')).toBeNull();
  const selection = document.getSelection() ?? panic("Missing selection");
  selection.removeAllRanges();
  selection.addRange(range);
  expect(selectionAnchorsFrom(selection, container)).toMatchObject([
    { startOffset: 0, endOffset: words.length, quote: words },
  ]);
});

test("Czech note references and return links stay outside the copy and on the text axis", () => {
  const { container } = renderBook(
    sentence,
    [],
    [
      {
        ...paragraph("p62", [text("Poznámka "), link("body", "[62]")]),
        note: { type: "footnote", label: "62" },
      },
    ],
  );
  const range = selectBlock(container, "body");
  expect(cleanSelectionText(range)).toBe("(viz body a [63] tohoto rozsudku)");
  expect(cleanSelectionText(selectBlock(container, "p62"))).toBe("Poznámka");
  expect(
    container.querySelector('a.reader-note-ref[href="#body"]')?.textContent,
  ).toBe("[62]");
  const selection = document.getSelection() ?? panic("Missing selection");
  selection.removeAllRanges();
  selection.addRange(range);
  expect(selectionAnchorsFrom(selection, container)).toMatchObject([
    {
      startOffset: 0,
      endOffset: plainTextOf(sentence).length,
      quote: plainTextOf(sentence),
    },
  ]);
});

test("a note a book only lists beside its text keeps its mark and preview", () => {
  // Markdown lists the note's blocks and writes no note metadata on them.
  const listed = {
    kind: "footnote" as const,
    label: "1",
    noteId: "a",
    blocks: [paragraph("a-p0", [text("Srov. další ustanovení.")])],
  };
  const { container } = renderBook(
    [text("Plavidlo je loď."), superscript],
    [listed],
  );
  const mark = container.querySelector('a.reader-note-ref[href="#a-p0"]');
  expect(mark?.textContent).toBe("[1]");
  expect(cleanSelectionText(selectBlock(container, "body"))).toBe(
    "Plavidlo je loď.",
  );
});

test("a listed note leads back to the superscript or link that calls it", () => {
  for (const call of [superscript, link("a-p0", "[1]")]) {
    for (const marked of [true, false]) {
      const block = paragraph("a-p0", [
        text("Explanation "),
        link("body", "↑"),
      ]);
      const view = renderBook(
        [text("Text"), call],
        [
          {
            label: "1",
            noteId: "a",
            blocks: [
              marked
                ? { ...block, note: { type: "footnote", label: "1" } }
                : block,
            ],
          },
        ],
      );
      expect(
        view.container.querySelector('a.reader-note-ref[href="#body"]')
          ?.textContent,
      ).toBe("↑");
      expect(cleanSelectionText(selectBlock(view.container, "a-p0"))).toBe(
        "Explanation",
      );
      view.unmount();
    }
  }
});

test("a listed note of several paragraphs leads back from its last one", () => {
  for (const call of [superscript, link("a-p0", "[1]")]) {
    const view = renderBook(
      [text("Text"), call],
      [
        {
          label: "1",
          noteId: "a",
          blocks: [
            paragraph("a-p0", [text("Opening.")]),
            paragraph("a-p1", [text("Continuation "), link("body", "↑")]),
          ],
        },
      ],
    );
    expect(
      view.container.querySelector('a.reader-note-ref[href="#body"]')
        ?.textContent,
    ).toBe("↑");
    expect(cleanSelectionText(selectBlock(view.container, "a-p1"))).toBe(
      "Continuation",
    );
    view.unmount();
  }
});

test("copying a paragraph without notes preserves its rendered words", async () => {
  await assertProperty(
    "copying a paragraph without notes preserves its rendered words",
    fc.property(
      fc.array(
        fc.record({
          label: fc.constantFrom(
            "1",
            "[62]",
            "Rn. 1",
            "článek",
            "§ 2",
            "Absatz 3",
          ),
          resolved: fc.boolean(),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      (items) => {
        const blocks = items.flatMap(({ resolved }, i) =>
          resolved ? [paragraph(`p${i}`, [text("Text")])] : [],
        );
        const inlines = items.flatMap(({ label }, i) => [
          text(" viz "),
          link(`p${i}`, label),
        ]);
        const view = renderBook(inlines, [], blocks);
        expect(cleanSelectionText(selectBlock(view.container, "body"))).toBe(
          items.map(({ label }) => `viz ${label}`).join(" "),
        );
        view.unmount();
      },
    ),
  );
});
