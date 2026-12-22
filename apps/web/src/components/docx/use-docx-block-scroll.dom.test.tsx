import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DocxEditorRef } from "./app-docx-editor";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { StrictMode } = await import("react");
const { useDocxBlockScroll } = await import("./use-docx-block-scroll");
const { useInspectorCommandStore } =
  await import("../inspector/inspector-command-store");
const { FOLIO_SCROLL_EVENT } = await import("@/lib/folio-scroll-event");

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  useInspectorCommandStore.setState(useInspectorCommandStore.getInitialState());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const harness = () => {
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  let painted = false;
  let live = false;
  const editor = {
    getEditorRef: () => ({
      getView: () => (live ? {} : null),
      getLayout: () => (painted ? { pages: [{}] } : null),
    }),
    ensureEditorView: (options?: { focus?: boolean }) => {
      expect(options?.focus).toBe(false);
    },
    onLayoutChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scrollToBlock: (id: string) => {
      calls.push(id);
      return true;
    },
    highlightPassage: ({
      blockId,
      text,
    }: {
      blockId: string;
      text: string;
    }) => {
      calls.push(`${blockId}/${text}`);
      return "block" as const;
    },
  };
  const hook = renderHook((id) => useDocxBlockScroll(id), {
    initialProps: "doc",
    wrapper: StrictMode,
  });
  return {
    ...hook,
    calls,
    listeners,
    mount: () => hook.result.current.attach(editor),
    live: () => {
      live = true;
      hook.result.current.ready();
    },
    paint: () => {
      painted = true;
      act(() => {
        for (const listener of listeners) {
          listener();
        }
      });
    },
  };
};

const request = () => {
  act(() => {
    useInspectorCommandStore
      .getState()
      .requestBlockScroll({ tabId: "doc", blockId: "one", text: "quote" });
  });
};

test("a request before mount waits for view and layout and accepts block fallback once per sequence", () => {
  request();
  const h = harness();
  h.mount();
  h.live();
  expect(h.calls).toEqual([]);
  h.paint();
  h.paint();
  expect(h.calls).toEqual(["one/quote"]);
  expect(h.listeners.size).toBe(0);
  expect(useInspectorCommandStore.getState().pendingBlockScroll).toBeNull();
  request();
  expect(h.calls).toEqual(["one/quote", "one/quote"]);
});

test("latest addressed event wins and broadcast text never highlights", () => {
  const h = harness();
  h.mount();
  request();
  const send = (fieldId?: string) => {
    window.dispatchEvent(
      new CustomEvent(FOLIO_SCROLL_EVENT, {
        detail: { blockId: "two", text: "excerpt", fieldId },
      }),
    );
  };
  send("doc");
  send("other");
  h.paint();
  h.live();
  send();
  expect(h.calls).toEqual(["two/excerpt", "two"]);
});

test("a detached editor cannot scroll after a later paint", () => {
  const h = harness();
  h.mount();
  h.live();
  request();
  expect(h.listeners.size).toBe(1);
  h.result.current.attach(null);
  h.rerender("other");
  h.mount();
  h.paint();
  expect(h.listeners.size).toBe(0);
  expect(h.calls).toEqual([]);
});

test("a queued citation opens a real deferred read-only Folio view from a DOCX buffer", async () => {
  const { createDocx, createEmptyDocument } = await import("@stll/folio-react");
  const { DocxEditor } = await import("./app-docx-editor");
  const { IntlProvider } = await import("use-intl");
  const { loadLocaleMessages } = await import("@/i18n/i18n-store");
  const messages = await loadLocaleMessages("en");
  const { useComposedRefs } = await import("@stll/ui/effects-refs");
  const { createRef } = await import("react");
  const ref = createRef<DocxEditorRef>();
  const { render, waitFor } = await import("@testing-library/react");
  const doc = createEmptyDocument({ initialText: "Synthetic evidence" });
  const first = doc.package.document.content.at(0);
  if (first?.type !== "paragraph") {
    panic("Expected a paragraph");
  }
  first.paraId = "12345678";
  const buffer = await createDocx(doc);
  useInspectorCommandStore
    .getState()
    .requestBlockScroll({ tabId: "doc", blockId: first.paraId });
  const Preview = () => {
    const scroll = useDocxBlockScroll("doc");
    const handle = useComposedRefs(ref, scroll.attach);
    return (
      <DocxEditor
        accessibleName="Test preview"
        documentBuffer={buffer}
        ref={handle}
        onCompatibilityChange={scroll.ready}
        onEditorViewReady={scroll.ready}
        readOnly
        showOutline={false}
        showToolbar={false}
      />
    );
  };
  await act(async () => {
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Preview />
      </IntlProvider>,
    );
  });
  await waitFor(() => {
    expect(useInspectorCommandStore.getState().pendingBlockScroll).toBeNull();
    const state = ref.current?.getEditorRef()?.getState();
    expect(
      state?.doc.textBetween(state.selection.from, state.selection.to),
    ).toBe("Synthetic evidence");
  });
});
