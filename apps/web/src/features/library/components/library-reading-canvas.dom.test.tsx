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
  const page = (sectionId: string, matchIndex: number | null) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <LibraryReadingCanvas
          sectionId={sectionId}
          blocks={[]}
          matchIndex={matchIndex}
          query={term}
          textScale={createReaderTextScale({})}
        >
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
  const target = view.getAllByText(term).at(1) ?? panic("Missing match");
  target.getBoundingClientRect = () => new DOMRect(0, 500, 48, 16);
  view.rerender(page("delivery", 1));
  expect(scroll).toHaveBeenCalledWith({
    behavior: "instant",
    top: 820 - READER_BREADCRUMB_CLEARANCE,
  });
  view.rerender(page("remedies", null));
  expect(viewport().scrollTop).toBe(0);
});
