import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DocxEditorRef } from "./app-docx-editor";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { StrictMode } = await import("react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { stellaToast } = await import("@stll/ui/toast");
const { createEmptyDocument } = await import("@stll/folio-react");
const { useDocxBlockScroll } = await import("./use-docx-block-scroll");
const { useInspectorCommandStore } =
  await import("../inspector/inspector-command-store");
const { documentPlaceKey } = await import("@stll/api-contract/document-place");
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

const comment = (id: number, paraId: string, parentId?: number) => ({
  id,
  author: "Eva",
  content: [{ type: "paragraph" as const, paraId, content: [] }],
  ...(parentId === undefined ? {} : { parentId }),
});

const empty = createEmptyDocument();
const commented = {
  ...empty,
  package: {
    ...empty.package,
    document: {
      ...empty.package.document,
      comments: [comment(7, "5A3B1C2D"), comment(9, "5A3B1C2E", 7)],
    },
  },
};

const harness = (missing = false) => {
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
      return missing ? ("none" as const) : ("block" as const);
    },
    getCommentAnchors: () => [
      { commentId: 7, blockId: "three", quote: "24 000 Kč" },
    ],
    getDocument: () => commented,
    createAIEditSnapshot: () => ({
      blocks: [
        { id: "price", text: "5. Cena" },
        { id: "first", text: "Cena činí 24 000 Kč." },
        { id: "second", text: "5.2 Cena činí\u00a024 000 Kč." },
      ],
    }),
    setCommentsPanelOpen: (open: boolean) => {
      calls.push(`comments ${open ? "open" : "closed"}`);
    },
  };
  const hook = renderHook((id) => useDocxBlockScroll(id), {
    initialProps: "doc",
    wrapper: ({ children }) => (
      <StrictMode>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </IntlProvider>
      </StrictMode>
    ),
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

test.each([
  ["a comment", "5A3B1C2D"],
  ["a reply", "5A3B1C2E"],
])("%s a notification points at is shown once, with its text", (_, paraId) => {
  act(() => {
    useInspectorCommandStore
      .getState()
      .requestDocxComment({ tabId: "doc", commentKey: paraId });
  });
  const h = harness();
  h.mount();
  h.live();
  expect(h.calls).toEqual([]);
  h.paint();
  h.paint();
  expect(h.calls).toEqual(["comments open", "three/24 000 Kč"]);
  expect(useInspectorCommandStore.getState().pendingDocxComment).toBeNull();
});

test("a comment the document no longer has is said to be gone", () => {
  const toasts = spyOn(stellaToast, "add");
  try {
    const h = harness();
    h.mount();
    h.live();
    h.paint();
    act(() => {
      useInspectorCommandStore
        .getState()
        .requestDocxComment({ tabId: "doc", commentKey: "00000001" });
    });
    expect(h.calls).toEqual([]);
    expect(toasts).toHaveBeenCalledTimes(1);
    expect(toasts.mock.calls.at(0)?.[0].title).toBe(
      messages.folio.comments.gone,
    );
    expect(useInspectorCommandStore.getState().pendingDocxComment).toBeNull();
  } finally {
    toasts.mockRestore();
  }
});

test("a change is shown in its own paragraph, also where another says the same", () => {
  const h = harness();
  h.mount();
  h.live();
  h.paint();
  act(() => {
    useInspectorCommandStore.getState().requestDocxPlace({
      tabId: "doc",
      place: {
        key: documentPlaceKey("Cena činí 24 000 Kč."),
        nth: 1,
        twins: 2,
      },
    });
  });
  expect(h.calls).toEqual(["second/5.2 Cena činí\u00a024 000 Kč."]);
  expect(useInspectorCommandStore.getState().pendingDocxPlace).toBeNull();
});

test("a change whose paragraph is gone from the open document says so", () => {
  const toasts = spyOn(stellaToast, "add");
  try {
    const h = harness();
    h.mount();
    h.live();
    h.paint();
    act(() => {
      useInspectorCommandStore.getState().requestDocxPlace({
        tabId: "doc",
        place: { key: documentPlaceKey("Smluvní pokuta"), nth: 0, twins: 1 },
      });
    });
    expect(h.calls).toEqual([]);
    expect(toasts).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveBeenCalledWith(
      expect.objectContaining({
        title: messages.fileDetail.changeNotInDocument,
      }),
    );
    expect(useInspectorCommandStore.getState().pendingDocxPlace).toBeNull();
  } finally {
    toasts.mockRestore();
  }
});

test("a repeated sentence in a document edited since is shown with a word of doubt", () => {
  const toasts = spyOn(stellaToast, "add");
  try {
    const h = harness();
    h.mount();
    h.live();
    h.paint();
    act(() => {
      useInspectorCommandStore.getState().requestDocxPlace({
        tabId: "doc",
        place: {
          key: documentPlaceKey("Cena činí 24 000 Kč."),
          nth: 0,
          twins: 3,
        },
      });
    });
    expect(h.calls).toHaveLength(1);
    expect(toasts).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveBeenCalledWith(
      expect.objectContaining({ title: messages.fileDetail.changePlaceUnsure }),
    );
  } finally {
    toasts.mockRestore();
  }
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
  const { createDocx } = await import("@stll/folio-react");
  const { DocxEditor } = await import("./app-docx-editor");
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

test("a deleted passage is consumed once a real view can resolve it", () => {
  request();
  const h = harness(true);
  h.mount();
  h.live();
  expect(useInspectorCommandStore.getState().pendingBlockScroll).not.toBeNull();
  h.paint();
  expect(h.calls).toEqual(["one/quote"]);
  expect(useInspectorCommandStore.getState().pendingBlockScroll).toBeNull();
});
