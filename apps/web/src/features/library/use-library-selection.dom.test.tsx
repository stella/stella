import { createRef } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { render, renderHook, act, cleanup } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { BlockRenderer } =
  await import("@stll/decision-reader/document-ast-text");
const { readerBlockByAnchor } =
  await import("@stll/decision-reader/reader-landing");
const { useLibrarySelection } = await import("./use-library-selection");
afterEach(() => {
  mock.restore();
  window.getSelection()?.removeAllRanges();
  cleanup();
});
afterAll(async () => await unregisterDomEnvironment());

test("a library note keeps its rendered passage across focus and jumps back to that block", () => {
  const ref = createRef<HTMLElement>();
  const text = "Delivery within fourteen days.";
  const anchorId = "article:7";
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          <article ref={ref}>
            <BlockRenderer
              variant="library-book"
              activeMatchIndex={-1}
              rangesByPieceId={{}}
              block={{
                type: "paragraph",
                id: "paragraph",
                anchorId,
                number: 48,
                inlines: [{ type: "text", text }],
                plainText: text,
              }}
            />
          </article>
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const { result } = renderHook(() => useLibrarySelection(ref));
  const article = ref.current ?? panic("Expected an article");
  const block =
    readerBlockByAnchor(article, anchorId) ??
    panic("Expected the rendered paragraph");
  const jump = spyOn(block, "scrollIntoView");
  const selection = window.getSelection() ?? panic("Expected a DOM selection");
  const select = () => {
    const range = document.createRange();
    range.selectNodeContents(block);
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  };
  act(select);
  act(() => result.current.compose());
  const draft = result.current;
  const anchor =
    draft.selectionState?.anchors.at(0) ?? panic("Expected a note passage");
  expect(anchor.blockAnchorId).toBe(anchorId);
  expect(anchor.quote).toContain(text);
  act(() => {
    selection.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  });
  expect(result.current.selectionState === draft.selectionState).toBe(true);
  act(() => draft.dismissSelection());
  expect(result.current.selectionState).toBeNull();
  result.current.jumpToBlock(anchor.blockAnchorId);
  expect(jump).toHaveBeenCalledTimes(1);
  act(select);
  act(() => result.current.compose());
  act(() => draft.dismissSelection());
  expect(result.current.selectionState?.mode).toBe("comment");
});
