import { createRef } from "react";
import type { ReactNode, RefObject } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";
import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { READER_ANNOTATION_VISIBILITIES } from "@stll/api-contract/legal-reader-annotations";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  DocumentMark,
  DocumentMarks,
} from "@/components/pdf/annotations/use-document-marks";
import type { PdfSelectionPassage } from "@/components/pdf/pdf-selection.logic";
import { toSafeId } from "@/lib/safe-id";

import { createWebTestEnvironment } from "../../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { PDF_SELECTION_CHAT, PdfSelectionToolbar } =
  await import("@/components/pdf/pdf-selection-toolbar");
const { pdfSelectionPassage } =
  await import("@/components/pdf/pdf-selection.logic");
const { locateSelection } =
  await import("@/components/pdf/annotations/document-mark-anchor.logic");
const { DETACHED_REASON, placeMark } =
  await import("@stll/api-contract/pdf-mark-placement");
const { DocumentCommentPreview, DocumentMarkBar } =
  await import("@/components/pdf/annotations/document-mark-bar");
const { DOCUMENT_MARK_BOX_ATTRIBUTE, DocumentMarkBoxes } =
  await import("@/components/pdf/annotations/document-mark-boxes");
const { DocumentMarksPanel } =
  await import("@/components/pdf/annotations/document-marks-panel");
const { documentAnnotationsOptions } =
  await import("@/components/pdf/annotations/document-annotations-query");
const { useDocumentMarks } =
  await import("@/components/pdf/annotations/use-document-marks");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");

const LINE_ONE = "The seller shall";
const LINE_TWO = "deliver the goods.";
/** The same page as LibPDF reads it: the lines joined by a newline. */
const LIBPDF_PAGE = `${LINE_ONE}\n${LINE_TWO}`;
const PAGE_IDS = ["page-a"];
const FIELD_ID = "field-1";

const originalGetClientRects = Object.getOwnPropertyDescriptor(
  Range.prototype,
  "getClientRects",
);
const originalGetBoundingClientRect = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "getBoundingClientRect",
);
Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
  configurable: true,
  value: () => new DOMRect(0, 0, 800, 600),
});
Object.defineProperty(Range.prototype, "getClientRects", {
  configurable: true,
  value: () => {
    const rect = new DOMRect(20, 40, 120, 20);
    return {
      0: rect,
      length: 1,
      item: () => rect,
      [Symbol.iterator]: () => [rect][Symbol.iterator](),
    };
  },
});

afterEach(async () => {
  mock.restore();
  document.getSelection()?.removeAllRanges();
  await act(async () => cleanup());
});
afterAll(async () => {
  if (originalGetClientRects === undefined) {
    Reflect.deleteProperty(Range.prototype, "getClientRects");
  } else {
    Object.defineProperty(
      Range.prototype,
      "getClientRects",
      originalGetClientRects,
    );
  }
  if (originalGetBoundingClientRect === undefined) {
    Reflect.deleteProperty(HTMLElement.prototype, "getBoundingClientRect");
  } else {
    Object.defineProperty(
      HTMLElement.prototype,
      "getBoundingClientRect",
      originalGetBoundingClientRect,
    );
  }
  await unregisterDomEnvironment();
});

const Providers = ({
  children,
  client,
}: {
  children: ReactNode;
  client?: InstanceType<typeof QueryClient>;
}) => (
  <QueryClientProvider client={client ?? new QueryClient()}>
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <ActionCapabilitiesProvider
          value={resolveActionCapabilities({
            role: "member",
            ai: true,
            deepl: false,
            ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
            desktop: "none",
            settings: undefined,
          })}
        >
          {children}
        </ActionCapabilitiesProvider>
      </FormattingProvider>
    </IntlProvider>
  </QueryClientProvider>
);

/** One page laid out as pdf.js lays out its text layer. */
const TextLayer = ({
  rootRef,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
}) => (
  <div ref={rootRef}>
    <div data-page-id="page-a">
      <div data-text-layer="page-a">
        <span>{LINE_ONE}</span>
        <br />
        <span>{LINE_TWO}</span>
      </div>
    </div>
  </div>
);

const textNode = (container: HTMLElement, text: string): Text => {
  const node = [...container.querySelectorAll("span")].find(
    (span) => span.textContent === text,
  )?.firstChild;
  if (!(node instanceof Text)) {
    throw new TypeError(`Missing text fixture: ${text}`);
  }
  return node;
};

const selectWithin = async (
  start: Text,
  startOffset: number,
  end: Text,
  endOffset: number,
) => {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
  });
  return range;
};

const libpdfPage = (text: string) => ({
  boxesByOffset: Array.from(text, (unit, index) =>
    unit === "\n" ? null : { x: index * 6, y: 700, width: 6, height: 12 },
  ),
  sha256: "page-digest",
  text,
  lineOrder: null,
});

test("a selection in the text layer becomes offsets into the page's extracted text", async () => {
  const rootRef = createRef<HTMLDivElement>();
  const view = render(<TextLayer rootRef={rootRef} />);
  const range = await selectWithin(
    textNode(view.container, LINE_ONE),
    LINE_ONE.indexOf("shall"),
    textNode(view.container, LINE_TWO),
    "deliver".length,
  );
  const root = rootRef.current ?? document.body;
  const passage = pdfSelectionPassage({
    pageNumberOf: (pageId) => PAGE_IDS.indexOf(pageId) + 1,
    range,
    root,
  });
  expect(passage?.layers).toEqual([
    {
      pageNumber: 1,
      text: "shall\ndeliver",
      before: LINE_ONE.indexOf("shall"),
      total: LINE_ONE.length + 1 + LINE_TWO.length,
    },
  ]);
  expect(
    locateSelection({
      layers: passage?.layers ?? [],
      pages: new Map([[1, libpdfPage(LIBPDF_PAGE)]]),
    }),
  ).toEqual({
    type: "located",
    spans: [
      {
        pageNumber: 1,
        startOffset: LIBPDF_PAGE.indexOf("shall"),
        endOffset: LIBPDF_PAGE.indexOf("deliver") + "deliver".length,
        quote: "shall\ndeliver",
      },
    ],
  });
});

test("the selection bar hands a highlight or a comment on the passage to the marks", async () => {
  const rootRef = createRef<HTMLDivElement>();
  const highlights: { passage: PdfSelectionPassage; color: string }[] = [];
  const comments: PdfSelectionPassage[] = [];
  const view = render(
    <Providers>
      <TextLayer rootRef={rootRef} />
      <PdfSelectionToolbar
        chat={PDF_SELECTION_CHAT.none}
        citedDocument={{
          fileFieldId: FIELD_ID,
          name: "Purchase agreement.pdf",
          reference: null,
        }}
        marking={{
          onComment: (passage) => {
            comments.push(passage);
          },
          onHighlight: (passage, { color }) => {
            highlights.push({ passage, color });
          },
        }}
        pageNumberOf={(pageId) => PAGE_IDS.indexOf(pageId) + 1}
        rootRef={rootRef}
      />
    </Providers>,
  );
  const select = async () =>
    await selectWithin(
      textNode(view.container, LINE_ONE),
      0,
      textNode(view.container, LINE_TWO),
      LINE_TWO.length,
    );

  await select();
  fireEvent.click(await view.findByRole("button", { name: "Teal" }));
  expect(highlights.map(({ color }) => color)).toEqual(["green"]);
  expect(highlights.at(0)?.passage.layers.map((layer) => layer.text)).toEqual([
    `${LINE_ONE}\n${LINE_TWO}`,
  ]);

  await select();
  fireEvent.click(await view.findByRole("button", { name: "Comment" }));
  expect(comments).toHaveLength(1);
});

const markOn = (overrides: Partial<DocumentMark>): DocumentMark => {
  const startOffset = LIBPDF_PAGE.indexOf("deliver");
  const anchor = {
    endOffset: startOffset + "deliver the goods".length,
    fieldId: FIELD_ID,
    pageNumber: 1,
    pdfOffsetVersion: null,
    pageTextSha256: "page-digest",
    quote: "deliver the goods",
    quotePrefix: "",
    quoteSuffix: "",
    startOffset,
  };
  return {
    ...anchor,
    authorId: "user-1",
    authorImage: null,
    authorName: "Alex Novák",
    body: "Check the delivery term.",
    color: null,
    createdAt: "2026-10-20T09:00:00.000Z",
    groupId: null,
    id: toSafeId<"legalReaderAnnotation">("mark-1"),
    kind: "comment",
    mine: true,
    style: null,
    updatedAt: "2026-10-20T09:00:00.000Z",
    versionNumber: 1,
    visibility: "private",
    placement: placeMark({
      anchor,
      page: libpdfPage(LIBPDF_PAGE),
      pagesRead: true,
      viewedFieldId: FIELD_ID,
    }),
    ...overrides,
  };
};

test("the comment preview shows its author and avatar outside the page layer", async () => {
  const mark = markOn({});
  const rootRef = createRef<HTMLDivElement>();
  const view = render(
    <Providers>
      <div ref={rootRef}>
        <DocumentMarkBoxes
          active={null}
          hovered={mark}
          marks={[mark]}
          viewport={{
            convertToViewportPoint: (x: number, y: number) => [x, 1000 - y],
          }}
        />
      </div>
      <DocumentCommentPreview mark={mark} rootRef={rootRef} />
    </Providers>,
  );
  await act(async () => {
    await new Promise((resolve) => {
      requestAnimationFrame(resolve);
    });
  });
  expect(view.container.textContent).not.toContain("Check the delivery term.");
  expect(view.getByText("Check the delivery term.")).toBeDefined();
  expect(view.getByText("Alex Novák")).toBeDefined();
  expect(view.baseElement.querySelector('[data-slot="avatar"]')).not.toBeNull();
});

test("a PDF comment keeps its panel and passage until the write succeeds", async () => {
  const first = Promise.withResolvers<never>();
  const writes: Parameters<DocumentMarks["create"]>[0][] = [];
  let closed = 0;
  const span = {
    pageNumber: 1,
    startOffset: 0,
    endOffset: 5,
    quote: "shall",
    pageTextSha256: "a".repeat(64),
  };
  const view = render(
    <Providers>
      <DocumentMarksPanel
        activeId={null}
        composing={{ quote: span.quote, spans: [span] }}
        marks={{
          available: true,
          marks: [],
          create: async (input) => {
            writes.push(input);
            if (writes.length === 1) {
              await first.promise;
            }
          },
          locate: async () => ({ type: "located", spans: [span] }),
          remove: async () => undefined,
          update: async () => undefined,
        }}
        onActivate={() => undefined}
        onClose={() => {
          closed += 1;
        }}
        onComposed={() => {
          closed += 1;
        }}
      />
    </Providers>,
  );
  const editor = () =>
    view.getByRole("textbox", { name: messages.folio.comment });
  const close = view.getByRole("button", { name: messages.common.close });
  fireEvent.change(editor(), { target: { value: "Check the term." } });
  fireEvent.keyDown(editor(), { key: "Enter" });
  expect(close.closest("fieldset")?.disabled).toBe(true);
  await act(async () => {
    first.reject(new TypeError("Unavailable"));
  });
  expect(closed).toBe(0);
  expect(close.closest("fieldset")?.disabled).toBe(false);
  expect(editor()).toHaveProperty("value", "Check the term.");
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });
  expect(writes).toHaveLength(2);
  expect(writes.at(1)).toEqual({
    body: "Check the term.",
    spans: [span],
    kind: "comment",
    visibility: "private",
  });
  expect(closed).toBe(1);
});

test.each([...READER_ANNOTATION_VISIBILITIES])(
  "a PDF draft can stay private after the other comment becomes %s",
  async (visibility) => {
    const mark = markOn({ groupId: "private-group" });
    const detached = markOn({
      id: toSafeId<"legalReaderAnnotation">("lost-page"),
      pageNumber: 2,
      groupId: mark.groupId,
      body: null,
      placement: { type: "detached", reason: DETACHED_REASON.textChanged },
    });
    const created: unknown[] = [];
    const updates: unknown[] = [];
    const panel = (current: DocumentMark) => (
      <Providers>
        <DocumentMarksPanel
          activeId={null}
          composing={null}
          onActivate={() => undefined}
          onClose={() => undefined}
          onComposed={() => undefined}
          marks={{
            available: true,
            marks: [current, detached],
            create: async (input) => created.push(input),
            update: async (input) => updates.push(input),
            remove: async () => undefined,
            locate: async () => ({ type: "located" as const, spans: [] }),
          }}
        />
      </Providers>
    );
    const view = render(panel(mark));
    fireEvent.click(
      view.getByRole("button", {
        name: messages.legalReader.annotations.editComment,
      }),
    );
    fireEvent.change(
      view.getByRole("textbox", { name: messages.folio.comment }),
      { target: { value: "Private copy" } },
    );
    view.rerender(
      panel({
        ...mark,
        visibility,
        body: "Later",
        updatedAt: "2026-10-20T09:05:00.000Z",
      }),
    );
    expect(
      view.queryByRole("button", { name: messages.clauses.keepMyText }),
    ).toBeNull();
    if (visibility === "shared") {
      expect(view.getByRole("alert").textContent).toContain(
        messages.clauses.commentNowMatter,
      );
      expect(
        view.getByRole("button", { name: messages.clauses.keepAndShare }),
      ).toBeTruthy();
    }
    fireEvent.click(
      view.getByRole("button", { name: messages.clauses.savePrivateComment }),
    );
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({
      kind: "comment",
      body: "Private copy",
      visibility: "private",
      spans: [{ pageNumber: mark.pageNumber, quote: mark.quote }],
    });
    expect(updates).toHaveLength(0);
  },
);

test("a placed mark is drawn on its page, a detached one is listed with its quote, and the author removes a comment", async () => {
  const placed = markOn({});
  const detached = markOn({
    id: toSafeId<"legalReaderAnnotation">("mark-2"),
    kind: "highlight",
    body: null,
    color: "yellow",
    style: "highlight",
    quote: "within thirty days",
    versionNumber: 1,
    placement: { type: "detached", reason: "other-version" },
  });
  const removed: string[] = [];
  const marks: DocumentMarks = {
    available: true,
    marks: [placed, detached],
    create: async () => await Promise.resolve(undefined),
    locate: async () =>
      await Promise.resolve({ type: "located" as const, spans: [] }),
    remove: async (id) => {
      removed.push(id);
      await Promise.resolve(undefined);
    },
    update: async () => await Promise.resolve(undefined),
  };
  const view = render(
    <Providers>
      <div style={{ position: "relative" }}>
        <DocumentMarkBoxes
          active={null}
          hovered={null}
          marks={marks.marks}
          viewport={{
            convertToViewportPoint: (x: number, y: number) => [x * 2, 1000 - y],
          }}
        />
      </div>
      <DocumentMarksPanel
        activeId={null}
        composing={null}
        marks={marks}
        onActivate={() => undefined}
        onClose={() => undefined}
        onComposed={() => undefined}
      />
    </Providers>,
  );

  const boxes = view.container.querySelectorAll<HTMLElement>(
    `[${DOCUMENT_MARK_BOX_ATTRIBUTE}]`,
  );
  // The placed comment only: the detached highlight has no place to be drawn.
  expect(
    [...boxes].map((box) => box.getAttribute(DOCUMENT_MARK_BOX_ATTRIBUTE)),
  ).toEqual(["mark-1"]);
  expect(boxes.item(0).style.left).toBe(
    `${String(LIBPDF_PAGE.indexOf("deliver") * 6 * 2)}px`,
  );

  expect(view.getByText("Check the delivery term.")).toBeTruthy();
  expect(view.getByText("Not on this version")).toBeTruthy();
  expect(view.getByText("within thirty days")).toBeTruthy();
  expect(
    view.getByText("Made on version 1; the page now reads differently."),
  ).toBeTruthy();

  const remove = view.getAllByRole("button", { name: "Delete" }).at(0);
  expect(remove).toBeDefined();
  if (remove !== undefined) {
    fireEvent.click(remove);
  }
  const dialog = view.getByRole("alertdialog", {
    name: messages.common.deleteCommentTitle,
  });
  expect(removed).toEqual([]);
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.common.deleteComment,
      }),
    );
  });
  expect(removed).toEqual(["mark-1"]);
});

test("a mark that keeps its first page lists the page it lost, with the mark's words", () => {
  const group = "group-1";
  const first = markOn({
    groupId: group,
    id: toSafeId<"legalReaderAnnotation">("mark-a"),
  });
  const lost = markOn({
    body: null,
    groupId: group,
    id: toSafeId<"legalReaderAnnotation">("mark-b"),
    pageNumber: 2,
    quote: "within thirty days",
    placement: { type: "detached", reason: DETACHED_REASON.textChanged },
  });
  const marks: DocumentMarks = {
    available: true,
    marks: [first, lost],
    create: async () => await Promise.resolve(undefined),
    locate: async () =>
      await Promise.resolve({ type: "located" as const, spans: [] }),
    remove: async () => await Promise.resolve(undefined),
    update: async () => await Promise.resolve(undefined),
  };
  const view = render(
    <Providers>
      <DocumentMarksPanel
        activeId={null}
        composing={null}
        marks={marks}
        onActivate={() => undefined}
        onClose={() => undefined}
        onComposed={() => undefined}
      />
    </Providers>,
  );

  expect(view.getByText("Not on this version")).toBeTruthy();
  expect(view.getByText("within thirty days")).toBeTruthy();
  expect(view.getByText("The words are no longer on page 2.")).toBeTruthy();
  // The placed comment and the lost page's entry both carry its words.
  expect(view.getAllByText("Check the delivery term.")).toHaveLength(2);
});

test("findDocumentMarkAtPoint reads at most one layer rect regardless of mark count and picks the smallest overlapping mark", async () => {
  const { findDocumentMarkAtPoint } =
    await import("@/components/pdf/pdf-selection-actions");
  const root = document.createElement("div");
  const toolbar = document.createElement("div");
  root.append(toolbar);

  let rectReads = 0;
  const attachTrackedRect = (
    element: HTMLElement,
    rect: Pick<
      DOMRect,
      "left" | "top" | "right" | "bottom" | "width" | "height"
    >,
  ) => {
    Object.defineProperty(element, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        rectReads += 1;
        return { ...rect, x: rect.left, y: rect.top, toJSON: () => rect };
      },
    });
  };

  const makePage = (pageId: string, layerTop: number, markCount: number) => {
    const page = document.createElement("div");
    page.dataset["pageId"] = pageId;
    const text = document.createElement("span");
    page.append(text);
    const layer = document.createElement("div");
    layer.dataset["documentMarkLayer"] = "true";
    attachTrackedRect(layer, {
      left: 100,
      top: layerTop,
      right: 700,
      bottom: layerTop + 800,
      width: 600,
      height: 800,
    });
    for (let i = 0; i < markCount; i += 1) {
      const box = document.createElement("div");
      box.setAttribute(DOCUMENT_MARK_BOX_ATTRIBUTE, `${pageId}-mark-${i}`);
      box.style.left = "10px";
      box.style.top = `${10 + i * 2}px`;
      box.style.width = `${200 - i}px`;
      box.style.height = "20px";
      attachTrackedRect(box, {
        left: 110,
        top: layerTop + 10 + i * 2,
        right: 310 - i,
        bottom: layerTop + 30 + i * 2,
        width: 200 - i,
        height: 20,
      });
      layer.append(box);
    }
    page.append(layer);
    root.append(page);
    return { page, text };
  };

  const page1 = makePage("p1", 50, 50);
  makePage("p2", 900, 50);

  // Off-page pointer (toolbar) performs zero layout reads.
  rectReads = 0;
  expect(
    findDocumentMarkAtPoint({ root, target: toolbar, x: 150, y: 70 }),
  ).toBeNull();
  expect(rectReads).toBe(0);

  // On-page pointer over 100 mounted boxes across 2 pages performs exactly 1 layer rect read
  // and picks the smallest overlapping box (p1-mark-5: top=20, height=20, width=195).
  rectReads = 0;
  expect(
    findDocumentMarkAtPoint({ root, target: page1.text, x: 120, y: 70 }),
  ).toBe("p1-mark-5");
  expect(rectReads).toBe(1);
});

const READER = {
  activeOrganizationId: "org-marks",
  email: "reader@example.test",
  id: "user-1",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const DOCUMENT = {
  entityId: "0199a3c4-5b6d-7e8f-9a0b-000000001001",
  fieldId: "0199a3c4-5b6d-7e8f-9a0b-000000001002",
  workspaceId: "0199a3c4-5b6d-7e8f-9a0b-000000001003",
};

type MarkSurface = "panel" | "bar";
const MARK_SURFACES = [
  { surface: "panel" },
  { surface: "bar" },
] as const satisfies { surface: MarkSurface }[];

/** The document's stored marks, on one of the surfaces that delete them. */
const StoredMarks = ({ surface }: { surface: MarkSurface }) => {
  const rootRef = createRef<HTMLDivElement>();
  const stored = useDocumentMarks({
    ...DOCUMENT,
    file: undefined,
    pageSource: "document",
  });
  const { placement } = markOn({});
  const marks = {
    ...stored,
    marks: stored.marks.map((mark) => ({ ...mark, placement })),
  };
  const mark = marks.marks.at(0);
  if (surface === "panel") {
    return (
      <DocumentMarksPanel
        activeId={null}
        composing={null}
        marks={marks}
        onActivate={() => undefined}
        onClose={() => undefined}
        onComposed={() => undefined}
      />
    );
  }
  return (
    <>
      <div ref={rootRef}>
        <DocumentMarkBoxes
          active={null}
          hovered={null}
          marks={marks.marks}
          viewport={{
            convertToViewportPoint: (x: number, y: number) => [x, 1000 - y],
          }}
        />
      </div>
      {mark ? (
        <DocumentMarkBar
          mark={mark}
          marks={marks}
          onAttach={() => undefined}
          onClose={() => undefined}
          onOpenComments={() => undefined}
          rootRef={rootRef}
        />
      ) : null}
    </>
  );
};

test.each(MARK_SURFACES)(
  "a mark shared elsewhere appears on the $surface while the file is open",
  async ({ surface }) => {
    const { placement: _placement, ...row } = markOn({
      fieldId: DOCUMENT.fieldId,
      id: toSafeId<"legalReaderAnnotation">(
        "0199a3c4-5b6d-7e8f-9a0b-000000001005",
      ),
    });
    const methods: string[] = [];
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          methods.push(new Request(input, init).method);
          return Response.json({ items: [row], limit: 100, nextCursor: null });
        },
        { preconnect: () => undefined },
      ),
    );
    const client = new QueryClient();
    client.setQueryData(
      documentAnnotationsOptions({
        ...DOCUMENT,
        viewer: {
          organizationId: READER.activeOrganizationId,
          userId: READER.id,
        },
      }).queryKey,
      [],
    );
    const view = render(
      <Providers client={client}>
        <AuthenticatedUserProvider user={READER}>
          <StoredMarks surface={surface} />
        </AuthenticatedUserProvider>
      </Providers>,
    );
    expect(
      view.queryByRole("button", { name: messages.common.delete }) === null,
    ).toBe(true);
    act(() => {
      applyWorkspaceRealtimeQueryActions(
        client,
        getWorkspaceRealtimeQueryActions(
          resourceSetUpdatedRealtimeEvent(
            RESOURCE_TYPE.LEGAL_READER_ANNOTATION,
          ),
          { queryClient: client, workspaceId: DOCUMENT.workspaceId },
        ),
      );
    });
    expect(
      await view.findByRole("button", { name: messages.common.delete }),
    ).toBeTruthy();
    expect(methods).toEqual(["GET"]);
    client.clear();
  },
);

test.each(MARK_SURFACES)(
  "a comment whose delete failed is back on the $surface, with a message that says so",
  async ({ surface }) => {
    const { placement: _placement, ...row } = markOn({
      fieldId: DOCUMENT.fieldId,
      id: toSafeId<"legalReaderAnnotation">(
        "0199a3c4-5b6d-7e8f-9a0b-000000001004",
      ),
    });
    const refused = Promise.withResolvers<Response>();
    const methods: string[] = [];
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const { method } = new Request(input, init);
          methods.push(method);
          return method === "DELETE"
            ? await refused.promise
            : Response.json({ items: [row], limit: 100, nextCursor: null });
        },
        { preconnect: () => undefined },
      ),
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    const client = new QueryClient();
    client.setQueryData(
      documentAnnotationsOptions({
        ...DOCUMENT,
        viewer: {
          organizationId: READER.activeOrganizationId,
          userId: READER.id,
        },
      }).queryKey,
      [row],
    );
    const view = render(
      <Providers client={client}>
        <AuthenticatedUserProvider user={READER}>
          <StoredMarks surface={surface} />
        </AuthenticatedUserProvider>
      </Providers>,
    );
    const deleteButton = async () =>
      await view.findByRole("button", { name: messages.common.delete });
    fireEvent.click(await deleteButton());
    fireEvent.click(
      await view.findByRole("button", { name: messages.common.deleteComment }),
    );
    await waitFor(() => {
      expect(methods).toEqual(["DELETE"]);
      expect(
        view.queryByRole("button", { name: messages.common.delete }) === null,
      ).toBe(true);
    });

    await act(async () => {
      refused.resolve(
        Response.json({ message: "Unavailable" }, { status: 503 }),
      );
    });
    expect(await deleteButton()).toBeTruthy();
    await waitFor(() => expect(methods).toEqual(["DELETE", "GET"]));
    expect(toast.mock.calls).toMatchObject([
      [{ title: messages.legalReader.annotations.deleteFailed }],
    ]);
    client.clear();
  },
);
