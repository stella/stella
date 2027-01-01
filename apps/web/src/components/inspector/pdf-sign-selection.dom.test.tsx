import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { IsPdfSelected } from "@/components/inspector/pdf-sign-selection";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act, cleanup, renderHook, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { RouterContextProvider } = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { useInlinePdfTabs, releaseInlinePdfTab } =
  await import("@/components/inspector/inline-pdf-tabs");
const { usePdfSignFlow } =
  await import("@/components/inspector/pdf-sign-action");
const { confirmPdfSignPlacement, endPdfSignPlacement } =
  await import("@/components/inspector/pdf-sign-placement-store");
const { isPdfInFrontInspectorTab, useIsPdfAddressed } =
  await import("@/components/inspector/pdf-sign-selection");
const { createPageOrganizerOperationOwner } =
  await import("@/components/pdf/page-organizer-upload.logic");
const en = (await import("@/i18n/langs/en.json")).default;
const { getAnalytics } = await import("@/lib/analytics/provider");
const { detached } = await import("@/lib/detached");
const { getCurrentWorkspaceDocument } =
  await import("@/lib/workspaces/use-workspace-view-params");
const {
  createMatterViewTestRouter,
  TEST_FILES_VIEW_ID,
  TEST_MATTER_ID: workspaceId,
} = await import("@/lib/workspaces/matter-view-test-router");

const copy = en.workspaces.files.pdfSigning;
const entityId = "a0123344-5566-7788-9900-aabbccddeeff";
const otherEntityId = "a1123344-5566-7788-9900-aabbccddeeff";
const fieldId = "b0123344-5566-7788-9900-aabbccddeeff";
const otherFieldId = "d0123344-5566-7788-9900-aabbccddeeff";
const sessionId = "90123344-5566-7788-9900-aabbccddeeff";
const LAUNCHED_HASH = "#pdf-signing-launched";

const documentPath = (search: Record<string, string>) =>
  `/workspaces/${workspaceId}/${TEST_FILES_VIEW_ID}/document?${new URLSearchParams(search).toString()}`;
const signedDocument = documentPath({ entity: entityId, field: fieldId });

/** Holds every handoff until the test answers it, and counts what follows. */
const stubSigningApi = ({ cancelStatus = 200 } = {}) => {
  const calls = { cancel: 0, handoff: 0 };
  let answer = Promise.withResolvers<undefined>();
  const expiresAt = "2100-01-01T00:00:00.000Z";
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("pdf-signing-handoffs")) {
          calls.handoff += 1;
          await answer.promise;
          return Response.json({
            deepLinkUrl: `http://localhost:3000/${LAUNCHED_HASH}`,
            expiresAt,
            sessionId,
          });
        }
        if (url.endsWith(`/pdf-signing-sessions/${sessionId}/cancel`)) {
          calls.cancel += 1;
          return Response.json(
            cancelStatus === 200
              ? {
                  closeReason: "user_cancelled",
                  expiresAt,
                  finalizedVersionNumber: null,
                  status: "cancelled",
                }
              : { message: "Unavailable" },
            { status: cancelStatus },
          );
        }
        if (url.includes("pdf-signing-sessions")) {
          return Response.json({
            closeReason: null,
            expiresAt,
            finalizedVersionNumber: 2,
            status: "finalized",
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return {
    calls,
    release: () => {
      answer.resolve(undefined);
      answer = Promise.withResolvers<undefined>();
    },
  };
};

const hasLaunched = () => window.location.hash === LAUNCHED_HASH;

/**
 * A surface that keeps rendering the signed version whatever is chosen: every
 * page opened after it loads for ever. Returns once the server holds the
 * handoff.
 */
const signWhileStillDrawn = async (
  useSelected: () => IsPdfSelected,
  options?: Parameters<typeof stubSigningApi>[0],
) => {
  const api = stubSigningApi(options);
  let page = Promise.resolve();
  const router = await createMatterViewTestRouter(
    signedDocument,
    () => null,
    undefined,
    async () => await page,
  );
  page = Promise.withResolvers<undefined>().promise;
  // As the app's `RouterProvider` does.
  router.history.subscribe(() =>
    detached(router.load(), "pdf-sign-selection.load"),
  );
  const client = new QueryClient();
  const owner = createPageOrganizerOperationOwner();
  const { result } = renderHook(
    () => usePdfSignFlow({ entityId, fieldId, workspaceId }, useSelected()),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>
          <RouterContextProvider router={router}>
            <IntlProvider locale="en" messages={en}>
              <ToastProvider closeLabel="Close notification">
                {children}
              </ToastProvider>
            </IntlProvider>
          </RouterContextProvider>
        </QueryClientProvider>
      ),
    },
  );
  const sign = async () => {
    const before = api.calls.handoff;
    act(() => {
      result.current.transferToSigning(owner.beginRequest(owner.operation), {
        entityId,
        fieldId,
        propertyId: workspaceId,
        workspaceId,
      });
    });
    act(() => confirmPdfSignPlacement(undefined));
    await waitFor(() => expect(api.calls.handoff).toBe(before + 1));
  };
  await sign();
  return { ...api, result, router, sign };
};

type Signing = Awaited<ReturnType<typeof signWhileStillDrawn>>;

const expectDropped = async ({ calls, release, result }: Signing) => {
  await act(async () => release());
  await waitFor(() => expect(calls.cancel).toBe(1));
  expect(hasLaunched()).toBe(false);
  expect(result.current.isSigning).toBe(false);
  expect(screen.getAllByText(copy.cancelledTitle)).not.toBeEmpty();
  expect(document.body.textContent).not.toContain(copy.waitingTitle);
};

const expectLaunched = async ({ calls, release }: Signing) => {
  await act(async () => release());
  await waitFor(() => expect(hasLaunched()).toBe(true));
  expect(calls.cancel).toBe(0);
};

const openTab = (id: string, tabEntityId = entityId) => {
  useInspectorTabsStore.getState().openFile({
    entityId: tabEntityId,
    fileName: `${id}.pdf`,
    id,
    label: `${id}.pdf`,
    pdfFileId: null,
    workspaceId,
  });
};

beforeEach(() => {
  useInspectorTabsStore.getState().closeAll();
  window.location.hash = "";
});
afterEach(async () => {
  await act(async () => {
    stellaToast.close();
  });
  cleanup();
  endPdfSignPlacement();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("signing on the document page follows the address", () => {
  type History = Signing["router"]["history"];
  const otherVersion = documentPath({ entity: entityId, field: otherFieldId });

  const signThen = async (go: (history: History) => void) => {
    const signing = await signWhileStillDrawn(useIsPdfAddressed);
    const { router } = signing;
    await act(async () => go(router.history));
    // Whatever the address says by now, the signed version is still drawn.
    expect(getCurrentWorkspaceDocument(router.state.matches)).toEqual({
      entityId,
      fieldId,
      workspaceId,
    });
    return signing;
  };

  test.each([
    ["another version", (history: History) => history.push(otherVersion)],
    [
      "another version, in place of this one,",
      (history: History) => history.replace(otherVersion),
    ],
    [
      "another document",
      (history: History) =>
        history.push(documentPath({ entity: otherEntityId, field: fieldId })),
    ],
    ["a page without a document", (history: History) => history.push("/chat")],
    [
      "the version before, by going back,",
      (history: History) => {
        history.push(otherVersion);
        history.push(signedDocument);
        history.back();
      },
    ],
  ])("%s chosen before the answer opens nothing", async (_name, go) => {
    await expectDropped(await signThen(go));
  });

  test("the same version at another page opens stella desktop", async () => {
    const samePdf = { entity: entityId, field: fieldId, pdfPage: "2" };
    const signing = await signThen((history) =>
      history.push(documentPath(samePdf)),
    );
    expect(signing.router.latestLocation.search).toMatchObject({ pdfPage: 2 });
    await expectLaunched(signing);
  });

  test("a navigation the person called off opens stella desktop", async () => {
    const blockerFn = mock(() => true);
    const signing = await signThen((history) => {
      history.block({ blockerFn, enableBeforeUnload: false });
      history.push("/chat");
    });
    expect(blockerFn).toHaveBeenCalledTimes(1);
    await expectLaunched(signing);
  });
});

describe("signing in the inspector follows the tab in front", () => {
  test("only the confirmed field of a clean inline edit can be signed", () => {
    openTab(fieldId);
    const original = { entityId, fieldId, workspaceId };
    const saved = { entityId, fieldId: otherFieldId, workspaceId };
    const session = {
      source: {
        ...original,
        propertyId: "file",
        fileName: "lease.pdf",
        versionId: "first",
      },
      editorRef: { current: null },
      receipt: { fieldId: otherFieldId, versionId: "second" },
      dirty: false,
    };
    try {
      useInlinePdfTabs.setState({ [fieldId]: session });
      expect(isPdfInFrontInspectorTab(original)).toBe(false);
      expect(isPdfInFrontInspectorTab(saved)).toBe(true);
      useInlinePdfTabs.setState({ [fieldId]: { ...session, dirty: true } });
      expect(isPdfInFrontInspectorTab(saved)).toBe(false);
    } finally {
      releaseInlinePdfTab(fieldId);
    }
  });

  const signInInspector = async (
    options?: Parameters<typeof stubSigningApi>[0],
  ) => {
    openTab(fieldId);
    return await signWhileStillDrawn(() => isPdfInFrontInspectorTab, options);
  };

  test.each([
    [
      "another version of the file",
      () =>
        useInspectorTabsStore.getState().openFileForEntity({
          entityId,
          fileName: "v1.pdf",
          id: otherFieldId,
          label: "v1.pdf",
          pdfFileId: null,
          workspaceId,
        }),
    ],
    ["another file", () => openTab(otherFieldId, otherEntityId)],
    [
      "no file, its tab closed",
      () => useInspectorTabsStore.getState().closeTab(fieldId),
    ],
  ])("%s chosen before the answer opens nothing", async (_name, leave) => {
    const signing = await signInInspector();
    act(leave);
    await expectDropped(signing);
  });

  test("a folded pane with the file still in front opens stella desktop", async () => {
    const signing = await signInInspector();
    act(() => useInspectorTabsStore.getState().setMinimized(true));
    await expectLaunched(signing);
  });

  test("a session that cannot be closed is reported, not shown, and signing works again", async () => {
    const captureError = spyOn(getAnalytics(), "captureError");
    const signing = await signInInspector({ cancelStatus: 500 });
    act(() => openTab(otherFieldId, otherEntityId));
    await expectDropped(signing);
    await waitFor(() =>
      expect(captureError.mock.calls.map(([, context]) => context)).toEqual([
        expect.objectContaining({
          fingerprintKey: "useDesktopPdfSign.closeDroppedSession:cause",
        }),
      ]),
    );
    expect(document.querySelectorAll('[data-slot="toast-title"]')).toHaveLength(
      1,
    );

    act(() => useInspectorTabsStore.getState().setActive(fieldId));
    await signing.sign();
    await act(async () => signing.release());
    await waitFor(() => expect(hasLaunched()).toBe(true));
  });
});
