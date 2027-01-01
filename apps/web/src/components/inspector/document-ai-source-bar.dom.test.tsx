import { createRef, useImperativeHandle } from "react";
import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DocumentAiSourceBar } =
  await import("@/components/inspector/document-ai-source-bar");
const engine = await import("@/lib/pdf/darkline-viewer");
const { PDFProvider, usePDFStoreApi } = await import("@/lib/pdf/pdf-context");
const { loadPDF } = await import("@/lib/pdf/pdf-loader");
const { getPageId } = await import("@/lib/pdf/utils");
const { answerMarksKeys, answerMarksOptions } =
  await import("@/lib/workspaces/queries/answer-marks");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { useWorkspaceStore } = await import("@/lib/workspaces/store");

const WORKSPACE_ID = "0199a3c4-5b6d-7e8f-9a0b-000000002001";
const ENTITY_ID = "0199a3c4-5b6d-7e8f-9a0b-000000002002";
const FILE_FIELD_ID = "0199a3c4-5b6d-7e8f-9a0b-000000002003";
const ANSWER_FIELD_ID = "0199a3c4-5b6d-7e8f-9a0b-000000002004";
const JUSTIFICATION_ID = "0199a3c4-5b6d-7e8f-9a0b-000000002005";
const PAGE_COUNT = 5;
const CITED_PAGE = 3;
const CITED_PAGE_ID = getPageId(FILE_FIELD_ID, CITED_PAGE);
const MARKS = {
  version: 1,
  boxes: [{ pageNumber: CITED_PAGE, xMin: 10, yMin: 20, xMax: 90, yMax: 30 }],
};

afterEach(async () => {
  await act(async () => cleanup());
  useWorkspaceStore.getState().clearJustifications();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** A five-page file, whose drawing is not under test. */
const openPdf = async () => {
  const page = (pageNumber: number) => ({
    canMask: async () => true,
    caret: async () => 0,
    destroyed: false,
    getViewport: ({ scale }: { scale: number }) => ({
      convertToPdfPoint: (x: number, y: number): [number, number] => [x, y],
      convertToViewportPoint: (x: number, y: number): [number, number] => [
        x,
        y,
      ],
      height: 800 * scale,
      rotation: 0,
      scale,
      width: 600 * scale,
    }),
    lines: async () => [],
    pageNumber,
    render: () => ({ cancel: () => {}, promise: Promise.resolve() }),
    rotate: 0,
  });
  spyOn(engine, "createReader").mockImplementation(() => () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      fingerprints: ["file"],
      getAttachments: async () => [],
      getGlyphs: async () => ({ text: "", boxes: new Float32Array() }),
      getPage: async (pageNumber: number) => page(pageNumber),
      encrypted: false,
      isXfa: false,
      numPages: PAGE_COUNT,
    }),
  }));
  const opened = await loadPDF({
    buffer: new ArrayBuffer(8),
    fileId: FILE_FIELD_ID,
    pageSource: "document",
  });
  return opened.unwrap();
};

/** The server: it stores an answer's marks once `finishMarks` lets it. */
const startServer = ({
  fails,
  marks = MARKS,
}: {
  fails?: "refused" | "malformed" | "busy at first";
  marks?: typeof MARKS;
} = {}) => {
  const finished = Promise.withResolvers<undefined>();
  let stored = false;
  let answersRead = 0;
  let marksRequested = 0;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith("/bounding-boxes")) {
          marksRequested += 1;
          if (fails === "busy at first" && marksRequested === 1) {
            return Response.json(
              {
                code: "action_concurrency_busy",
                message: "Too many actions are running.",
                hint: "Wait for an action to finish.",
                retryable: true,
                retryAfterMs: 1,
              },
              { status: 429 },
            );
          }
          await finished.promise;
          if (fails === "malformed") {
            return Response.json({});
          }
          if (fails === "refused") {
            return Response.json({ message: "Unavailable" }, { status: 502 });
          }
          stored = true;
          return Response.json({ boxes: marks.boxes });
        }
        if (url.endsWith("/justifications/query")) {
          answersRead += 1;
          return Response.json([
            {
              id: JUSTIFICATION_ID,
              fieldId: ANSWER_FIELD_ID,
              content: {
                version: 1,
                blocks: [
                  {
                    kind: "pdf-bates",
                    fileFieldId: FILE_FIELD_ID,
                    statements: [
                      {
                        text: "Supplier Agreement",
                        citations: [
                          { bates: "FILE-4", pageNumber: CITED_PAGE + 1 },
                          { bates: "FILE-3", pageNumber: CITED_PAGE },
                        ],
                      },
                    ],
                  },
                ],
              },
              boundingBoxes: stored ? marks : null,
              fileFieldIds: [FILE_FIELD_ID],
            },
          ]);
        }
        // What the bar shows about the answer is not under test.
        return await Promise.withResolvers<Response>().promise;
      },
      { preconnect: () => undefined },
    ),
  );
  return {
    finishMarks: async () =>
      await act(async () => {
        finished.resolve(undefined);
        await finished.promise;
      }),
    answersRead: () => answersRead,
    marksRequested: () => marksRequested,
  };
};

type Store = ReturnType<typeof usePDFStoreApi>;
const ExposeStore = ({ ref }: { ref: Ref<Store> }) => {
  const store = usePDFStoreApi();
  useImperativeHandle(ref, () => store, [store]);
  return null;
};

const createClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });

/** Opens the file from its answer, in the app whose reads `client` holds. */
const openAnswer = async (client: InstanceType<typeof QueryClient>) => {
  const pdf = await openPdf();
  const store = createRef<Store>();
  const file = {
    id: FILE_FIELD_ID,
    entityId: ENTITY_ID,
    label: "Contract.pdf",
    fileName: "Contract.pdf",
    mimeType: "application/pdf",
    pdfFileId: null,
    justificationFieldId: ANSWER_FIELD_ID,
    propertyId: "property-file",
    workspaceId: WORKSPACE_ID,
  };
  const open = () => {
    useInspectorTabsStore.getState().openFile(file);
    const tab = useInspectorTabsStore
      .getState()
      .tabs.find((candidate) => candidate.id === FILE_FIELD_ID);
    if (tab?.type !== "pdf") {
      throw new Error("Expected an open file");
    }
    return tab;
  };
  let activeTab = open();
  const tree = (isActiveTab: boolean) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <PDFProvider
            fieldId={FILE_FIELD_ID}
            fitToWidth={null}
            startPage={1}
            surface="document-pdf"
          >
            <ExposeStore ref={store} />
            <DocumentAiSourceBar
              activeTab={activeTab}
              fieldId={ANSWER_FIELD_ID}
              isActiveTab={isActiveTab}
              workspaceId={WORKSPACE_ID}
            />
          </PDFProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree(true));
  await act(async () => {
    store.current?.getState().setDocument(pdf);
  });
  return {
    reopen: async () =>
      await act(async () => {
        activeTab = open();
        view.rerender(tree(true));
      }),
    close: async () => await act(async () => view.unmount()),
    /** The viewer has finished its jump and shows this page alone. */
    readPage: async (page: number) =>
      await act(async () => {
        store.current?.setState({
          readingPageId: getPageId(FILE_FIELD_ID, page),
          scrollTo: null,
        });
      }),
    /** The reader follows another citation, whose jump is under way. */
    goToPage: async (page: number) =>
      await act(async () => {
        store.current
          ?.getState()
          .setScrollTo({ pageId: getPageId(FILE_FIELD_ID, page) });
      }),
    scrollTo: () => store.current?.getState().scrollTo,
    show: async (isActiveTab: boolean) =>
      await act(async () => view.rerender(tree(isActiveTab))),
  };
};

const MARK_TARGET = {
  pageId: CITED_PAGE_ID,
  target: { kind: "justification", id: JUSTIFICATION_ID },
} as const;

test("a first opening lands on the cited page while its mark is worked out", async () => {
  const server = startServer();
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await waitFor(() =>
    expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
  );
});

test("a mark on a later page keeps the reader on the first cited page", async () => {
  const marks = {
    ...MARKS,
    boxes: MARKS.boxes.map((box) => ({ ...box, pageNumber: CITED_PAGE + 1 })),
  };
  const server = startServer({ marks });
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await waitFor(() =>
    expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
  );
  await server.finishMarks();
  await waitFor(() =>
    expect(
      useWorkspaceStore.getState().justifications.at(0)?.boundingBoxes,
    ).toEqual(marks),
  );
  expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID });
});

test("the mark follows its page, asked for once", async () => {
  const server = startServer();
  const client = createClient();
  const reader = await openAnswer(client);
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await reader.readPage(CITED_PAGE);
  await server.finishMarks();
  await waitFor(() => expect(reader.scrollTo()).toEqual(MARK_TARGET));
  // The request ends, so the bar stops saying that it is loading.
  await waitFor(() =>
    expect(
      client.isFetching({
        predicate: ({ queryKey }) => queryKey.includes(JUSTIFICATION_ID),
      }),
    ).toBe(0),
  );
  expect(server.marksRequested()).toBe(1);
});

test("closing the document while the mark is worked out asks for it once", async () => {
  const server = startServer();
  const client = createClient();
  const first = await openAnswer(client);
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await first.close();
  const second = await openAnswer(client);
  await second.close();
  await server.finishMarks();
  const third = await openAnswer(client);
  await waitFor(() => expect(third.scrollTo()).toEqual(MARK_TARGET));
  expect(server.marksRequested()).toBe(1);
});

test("hiding the document while the mark is worked out asks for it once", async () => {
  const server = startServer();
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await reader.show(false);
  await server.finishMarks();
  await reader.show(true);
  await waitFor(() => expect(reader.scrollTo()).toEqual(MARK_TARGET));
  expect(server.marksRequested()).toBe(1);
});

test("a late mark leaves a reader on another page where they are", async () => {
  const server = startServer();
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await waitFor(() =>
    expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
  );
  await reader.readPage(CITED_PAGE);
  await reader.readPage(CITED_PAGE + 1);
  // Coming back does not undo having left.
  await reader.readPage(CITED_PAGE);
  const read = server.answersRead();
  await server.finishMarks();
  await waitFor(() =>
    expect(
      useWorkspaceStore.getState().justifications.at(0)?.boundingBoxes,
    ).toEqual(MARKS),
  );
  expect(server.answersRead()).toBeGreaterThan(read);
  expect(reader.scrollTo()).toBeNull();
});

test("a jump that stops below another page still gets its mark", async () => {
  const server = startServer();
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await waitFor(() =>
    expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
  );
  await reader.readPage(CITED_PAGE - 1);
  await server.finishMarks();
  await waitFor(() => expect(reader.scrollTo()).toEqual(MARK_TARGET));
});

test("a late mark does not stop a jump to another citation", async () => {
  const server = startServer();
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await waitFor(() =>
    expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
  );
  await reader.goToPage(CITED_PAGE + 1);
  await server.finishMarks();
  await waitFor(() =>
    expect(
      useWorkspaceStore.getState().justifications.at(0)?.boundingBoxes,
    ).toEqual(MARKS),
  );
  expect(reader.scrollTo()).toEqual({
    pageId: getPageId(FILE_FIELD_ID, CITED_PAGE + 1),
  });
});

test.each([{ fails: "refused" }, { fails: "malformed" }] as const)(
  "a $fails request is not sent again by a later opening or a refresh",
  async ({ fails }) => {
    const server = startServer({ fails });
    const client = createClient();
    const first = await openAnswer(client);
    await waitFor(() => expect(server.marksRequested()).toBe(1));
    await server.finishMarks();
    await waitFor(() =>
      expect(client.isFetching({ queryKey: answerMarksKeys.requests() })).toBe(
        0,
      ),
    );
    await act(async () => {
      void client.invalidateQueries();
      await Promise.resolve();
    });
    await first.close();
    const second = await openAnswer(client);
    await waitFor(() =>
      expect(second.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
    );
    expect(server.marksRequested()).toBe(1);
  },
);

test("a citation pointed at before its document opens shares the request", async () => {
  const server = startServer();
  const client = createClient();
  const pointed = client.query(
    answerMarksOptions(WORKSPACE_ID, JUSTIFICATION_ID),
  );
  const reader = await openAnswer(client);
  await waitFor(() =>
    expect(reader.scrollTo()).toEqual({ pageId: CITED_PAGE_ID }),
  );
  await server.finishMarks();
  expect(await pointed).toEqual({ type: "stored" });
  await waitFor(() => expect(reader.scrollTo()).toEqual(MARK_TARGET));
  expect(server.marksRequested()).toBe(1);
});

test("a document opened by a citation whose request was refused asks again and moves to the mark", async () => {
  const server = startServer({ fails: "busy at first" });
  const client = createClient();
  const clicked = await client.query(
    answerMarksOptions(WORKSPACE_ID, JUSTIFICATION_ID),
  );
  expect(clicked.type).toBe("failed");
  expect(server.marksRequested()).toBe(1);
  const reader = await openAnswer(client);
  await waitFor(() => expect(server.marksRequested()).toBe(2));
  await server.finishMarks();
  await waitFor(() => expect(reader.scrollTo()).toEqual(MARK_TARGET));
  expect(server.marksRequested()).toBe(2);
});

test("every press on the same answer returns to the mark after scrolling away", async () => {
  const server = startServer();
  const reader = await openAnswer(createClient());
  await waitFor(() => expect(server.marksRequested()).toBe(1));
  await server.finishMarks();
  await waitFor(() => expect(reader.scrollTo()).toEqual(MARK_TARGET));
  for (const page of [CITED_PAGE + 1, CITED_PAGE - 1]) {
    await reader.readPage(page);
    expect(reader.scrollTo()).toBeNull();
    useWorkspaceStore.getState().setActiveJustification(null);
    await reader.reopen();
    expect(useWorkspaceStore.getState().activeJustification?.id).toBe(
      JUSTIFICATION_ID,
    );
    expect(reader.scrollTo()).toEqual(MARK_TARGET);
  }
  expect(server.marksRequested()).toBe(1);
});
