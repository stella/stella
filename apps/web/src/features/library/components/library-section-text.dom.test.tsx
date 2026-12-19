import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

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
  notes: ReturnType<typeof note>[],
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
