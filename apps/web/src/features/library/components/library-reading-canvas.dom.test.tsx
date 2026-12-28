import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { render, cleanup } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { SEARCH_HIT_MARK, TextMark } = await import("@stll/ui/text-mark");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { createReaderTextScale } =
  await import("@stll/decision-reader/reader-text-scale");
const { READER_BREADCRUMB_CLEARANCE } =
  await import("@stll/decision-reader/reader-landing");
const { LibraryReadingCanvas } = await import("./library-reading-canvas");

afterEach(() => {
  mock.restore();
  cleanup();
});
afterAll(async () => await unregisterDomEnvironment());

test("a book keeps the current passage on rerender, lands below the toolbar on find and resets on section change", () => {
  const term = "notice";
  const linkedText = "Linked passage";
  const page = (
    sectionId: string,
    matchIndex: number | null,
    passage: string | null = null,
  ) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <LibraryReadingCanvas
          sectionId={sectionId}
          matchIndex={matchIndex}
          query={term}
          passage={passage}
          textScale={createReaderTextScale({})}
        >
          <p data-anchor="b-9">{linkedText}</p>
          <TextMark {...SEARCH_HIT_MARK} data-reader-match-index="0">
            {term}
          </TextMark>
          <TextMark {...SEARCH_HIT_MARK} data-reader-match-index="1">
            {term}
          </TextMark>
        </LibraryReadingCanvas>
      </TooltipProvider>
    </IntlProvider>
  );
  const view = render(page("delivery", null));
  const viewport = () =>
    view.container.querySelector('[data-slot="reader-text-root"]') ??
    panic("Missing viewport");
  const original = viewport();
  original.scrollTop = 320;
  view.rerender(page("delivery", null));
  expect(viewport().scrollTop).toBe(320);
  const scroll = spyOn(original, "scrollTo");
  const passage = view.getByText(linkedText);
  passage.getBoundingClientRect = () => new DOMRect(0, 250, 48, 16);
  view.rerender(page("delivery", null, "b-9"));
  expect(passage.dataset["readerLanding"]).toBe("");
  expect(scroll).toHaveBeenCalledWith({
    behavior: "instant",
    top: 570 - READER_BREADCRUMB_CLEARANCE,
  });
  scroll.mockClear();
  original.scrollTop = 320;
  view.rerender(page("delivery", null, "b-9"));
  expect(scroll).not.toHaveBeenCalled();
  const target = view.getAllByText(term).at(1) ?? panic("Missing match");
  target.getBoundingClientRect = () => new DOMRect(0, 500, 48, 16);
  view.rerender(page("delivery", 1));
  expect(passage.dataset["readerLanding"]).toBeUndefined();
  expect(scroll).toHaveBeenCalledWith({
    behavior: "instant",
    top: 820 - READER_BREADCRUMB_CLEARANCE,
  });
  view.rerender(page("remedies", null));
  expect(viewport().scrollTop).toBe(0);
});

test("Contents marks the heading in view and jumps within the open chapter", async () => {
  const { ChapterHeadings } = await import("./chapter-headings");
  const article = document.createElement("article");
  const viewport = document.createElement("div");
  viewport.dataset["slot"] = "reader-text-root";
  viewport.append(article);
  const target = document.createElement("div");
  target.dataset["anchor"] = "notice";
  article.append(target);
  target.getBoundingClientRect = () => new DOMRect(0, -20, 60, 16);
  const scroll = spyOn(viewport, "scrollTo");
  const reveal = spyOn(Element.prototype, "scrollIntoView");
  const close = mock(() => undefined);
  const view = render(
    <TooltipProvider>
      <ChapterHeadings
        articleRef={{ current: article }}
        blocks={[
          {
            id: "notice",
            anchorId: "notice",
            type: "heading",
            level: 2,
            plainText: "Notice period",
            inlines: [{ type: "text", text: "Notice period" }],
          },
        ]}
        onJump={close}
      />
    </TooltipProvider>,
  );
  const button = view.getByRole("button", { name: "Notice period" });
  expect(button.getAttribute("aria-current")).toBe("location");
  expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  target.getBoundingClientRect = () => new DOMRect(0, 360, 60, 16);
  button.click();
  expect(scroll).toHaveBeenCalledWith({
    behavior: "instant",
    top: 360 - READER_BREADCRUMB_CLEARANCE,
  });
  expect(close).toHaveBeenCalledTimes(1);
});
