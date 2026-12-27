import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { REALTIME_EVENT_TYPE, RESOURCE_TYPE } from "@stll/api-contract";
import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { stellaToast } from "@stll/ui/toast";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { detached } from "@/lib/detached";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceFile } from "@/lib/workspaces/queries/entities";

GlobalRegistrator.register({ url: "http://localhost:3000" });
let respondLatest: (request: Request) => Promise<Response> | Response = () => {
  throw new TypeError("Unexpected status request");
};
let fetchBoundary: Mock<typeof globalThis.fetch>;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { workspaceFilesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { DocumentVerifications } = await import("./document-verifications");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { sourceKindsOptions } = await import("./use-source-kinds");
const { useClaimReviewActions } = await import("./use-claim-review-actions");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const kindWrites: unknown[] = [];
/** Kind reads fail while this is above zero, one failure per read. */
let failingKindReads = 0;
const workspaceId = "019a0000-0000-7000-8000-000000000001";
const listId = "019a0000-0000-7000-8000-000000000002";
const document = {
  entityId: "019a0000-0000-7000-8000-000000000003",
  fieldId: "019a0000-0000-7000-8000-000000000004",
  name: "Service agreement",
  fileName: "agreement.docx",
  parentId: null,
  mimeType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  sizeBytes: 24_000,
  uploadedAt: "2026-03-01T09:00:00.000Z",
} satisfies WorkspaceFile;
const clients: InstanceType<typeof QueryClient>[] = [];
const mountDocuments = (
  files: WorkspaceFile[],
  role: "admin" | "external" | "intern" | "member" | "owner" = "admin",
  kinds: "seeded" | "read" = "seeded",
  Beside: () => ReactNode = () => null,
) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: Infinity },
    },
  });
  clients.push(client);
  client.setQueryData(workspaceFilesOptions(workspaceId).queryKey, files);
  client.setQueryData(roleOptions.queryKey, role);
  // Every document starts as a record; the kind read is not what these
  // tests are about.
  const documentIds = files.map((file) => file.entityId);
  if (kinds === "seeded") {
    client.setQueryData(
      sourceKindsOptions({ workspaceId, listId, documentIds }).queryKey,
      new Map(documentIds.map((id) => [id, "document" as const])),
    );
  }
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <DocumentVerifications
            workspaceId={workspaceId}
            listId={listId}
            onOpenRun={() => undefined}
          />
          <Beside />
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};
const answerLatest = (
  respond: (request: Request) => Promise<Response> | Response,
) => {
  respondLatest = respond;
  fetchBoundary.mockClear();
  return fetchBoundary;
};
beforeEach(() => {
  fetchBoundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        if (
          request.method === "PATCH" &&
          new URL(request.url).pathname.endsWith("/source-documents")
        ) {
          const body: unknown = await request.json();
          kindWrites.push(body);
          return Response.json(body);
        }
        if (
          request.method === "POST" &&
          new URL(request.url).pathname.endsWith("/source-documents/kinds")
        ) {
          if (failingKindReads > 0) {
            failingKindReads -= 1;
            return Response.json(
              { message: "Kind read failed" },
              { status: 500 },
            );
          }
          // Read back after a write: what was last set, else a record.
          const { documentEntityIds } = v.parse(
            v.object({ documentEntityIds: v.array(v.string()) }),
            await request.json(),
          );
          const written = new Map(
            kindWrites.map((write) => {
              const { documentEntityId, sourceKind } = v.parse(
                v.object({
                  documentEntityId: v.string(),
                  sourceKind: v.string(),
                }),
                write,
              );
              return [documentEntityId, sourceKind];
            }),
          );
          return Response.json({
            documents: documentEntityIds.map((documentEntityId) => ({
              documentEntityId,
              sourceKind: written.get(documentEntityId) ?? "document",
            })),
          });
        }
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toContain("/verifications");
        return await respondLatest(request);
      },
      { preconnect: () => undefined },
    ),
  );
});

afterEach(() => {
  mock.restore();
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  fetchBoundary.mockClear();
  kindWrites.length = 0;
  failingKindReads = 0;
  respondLatest = () => {
    throw new TypeError("Unexpected status request");
  };
});
afterAll(async () => {
  // A settled mutation leaves React work scheduled; let it run while the DOM
  // globals still exist.
  fetchBoundary.mockRestore();
  await unregisterDomEnvironment();
});
test("an empty matter shows its document empty state without requesting statuses", () => {
  const boundary = answerLatest(() => Response.json({ runs: [] }));
  const view = mountDocuments([]);
  expect(view.getByText(messages.avt.documents.empty)).toBeTruthy();
  expect(
    view.queryByRole("button", { name: messages.common.verify }),
  ).toBeNull();
  expect(boundary).not.toHaveBeenCalled();
});
test("pending statuses disable verification and show no unverified verdict", async () => {
  const { promise: response, resolve: finish } =
    Promise.withResolvers<Response>();
  answerLatest(async () => response);
  const view = mountDocuments([document]);
  expect(
    view
      .getByRole("button", { name: messages.common.verify })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  expect(view.queryByText(messages.avt.documents.notVerified)).toBeNull();
  finish(Response.json({ runs: [] }));
  await waitFor(() =>
    expect(view.getByText(messages.avt.documents.notVerified)).toBeTruthy(),
  );
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.common.verify }),
    ),
  ).toBe(false);
});
test("a status error offers retry, keeps verification disabled, and recovers", async () => {
  let failed = true;
  const boundary = answerLatest(() =>
    failed
      ? Response.json({ message: "Status read failed" }, { status: 500 })
      : Response.json({ runs: [] }),
  );
  const view = mountDocuments([document]);
  await waitFor(() =>
    expect(
      view.getByText(messages.avt.documents.statusLoadFailed),
    ).toBeTruthy(),
  );
  expect(
    view
      .getByRole("button", { name: messages.common.verify })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  expect(view.queryByText(messages.avt.documents.notVerified)).toBeNull();
  failed = false;
  fireEvent.click(view.getByRole("button", { name: messages.common.retry }));
  await waitFor(() =>
    expect(view.getByText(messages.avt.documents.notVerified)).toBeTruthy(),
  );
  expect(view.queryByText(messages.avt.documents.statusLoadFailed)).toBeNull();
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.common.verify }),
    ),
  ).toBe(false);
  expect(boundary).toHaveBeenCalledTimes(2);
});
test("a loaded document keeps verification disabled without update permission", async () => {
  answerLatest(() => Response.json({ runs: [] }));
  const view = mountDocuments([document], "external");
  await waitFor(() =>
    expect(view.getByText(messages.avt.documents.notVerified)).toBeTruthy(),
  );
  expect(
    view
      .getByRole("button", { name: messages.common.verify })
      .getAttribute("aria-disabled"),
  ).toBe("true");
});

for (const code of Object.values(MODEL_RUN_CAP_CODES)) {
  test(`${code}: a limit refusal leaves the document available for a later verification`, async () => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("limit-toast");
    try {
      answerLatest((request) =>
        new URL(request.url).pathname.endsWith("/latest")
          ? Response.json({ runs: [] })
          : Response.json(
              { code, message: "Server English text", retryable: true },
              { status: 429 },
            ),
      );
      const view = mountDocuments([document]);
      await waitFor(() =>
        expect(view.getByText(messages.avt.documents.notVerified)).toBeTruthy(),
      );
      fireEvent.click(
        view.getByRole("button", { name: messages.common.verify }),
      );
      const expected =
        code === MODEL_RUN_CAP_CODES.active
          ? messages.errors.apiCodes.runActiveLimitReached
          : messages.errors.apiCodes.runDailyLimitReached;
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ title: expected, type: "error" }),
        ),
      );
      expect(
        isDisabledControl(
          view.getByRole("button", { name: messages.common.verify }),
        ),
      ).toBe(false);
      expect(view.getByText(messages.avt.documents.notVerified)).toBeTruthy();
      expect(
        view.queryByRole("button", { name: messages.common.open }),
      ).toBeNull();
    } finally {
      toast.mockRestore();
    }
  });
}
test("a document is marked as testimony through its switch", async () => {
  answerLatest(() => Response.json({ runs: [] }));
  const view = mountDocuments([document]);
  const toggle = view.getByRole("switch", {
    name: messages.avt.documents.testimony,
  });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  // The DOM test environment also forwards the click to the label's
  // control, so the same write can arrive twice; every write asks for
  // testimony.
  const write = {
    listId,
    documentEntityId: document.entityId,
    sourceKind: "testimony",
  };
  await waitFor(() => expect(kindWrites).toContainEqual(write));
  expect(kindWrites.every((sent) => Bun.deepEquals(sent, write))).toBe(true);
  expect(
    view
      .getByRole("switch", { name: messages.avt.documents.testimony })
      .getAttribute("aria-checked"),
  ).toBe("true");
});

test("a failed kind read says so where the switches are and recovers on retry", async () => {
  answerLatest(() => Response.json({ runs: [] }));
  failingKindReads = 1;
  const view = mountDocuments([document], "admin", "read");
  await waitFor(() =>
    expect(view.getByText(messages.avt.documents.kindsLoadFailed)).toBeTruthy(),
  );
  const toggle = () =>
    view.getByRole("switch", { name: messages.avt.documents.testimony });
  expect(Object.hasOwn(toggle().dataset, "disabled")).toBe(true);
  fireEvent.click(view.getByRole("button", { name: messages.common.retry }));
  // Polled assertions compare booleans: while the message is still shown, a
  // failing matcher on the DOM node formats the whole node graph, which
  // takes seconds per poll and starves the retry it is waiting for.
  await waitFor(() =>
    expect(
      view.queryByText(messages.avt.documents.kindsLoadFailed) === null,
    ).toBe(true),
  );
  await waitFor(() =>
    expect(Object.hasOwn(toggle().dataset, "disabled")).toBe(false),
  );
  expect(toggle().getAttribute("aria-checked")).toBe("false");
});

const runId = "019a0000-0000-7000-8000-000000000005";
const checkedRun = (contradicted: number) => ({
  id: runId,
  entityId: document.entityId,
  fileFieldId: document.fieldId,
  status: "completed",
  errorCode: null,
  entityVersionId: "019a0000-0000-7000-8000-000000000006",
  scope: { type: "document" },
  listId,
  createdAt: "2026-03-02T09:00:00.000Z",
  finishedAt: "2026-03-02T09:05:00.000Z",
  claimCounts: {
    supported: 9,
    tension: 0,
    contradicted,
    nocover: 0,
    notverifiable: 0,
    recordconflict: 0,
  },
});

test("a document's claim counts follow a claim checked again", async () => {
  let contradicted = 4;
  const boundary = answerLatest(() =>
    Response.json({
      runs: [checkedRun(contradicted)],
    }),
  );
  const view = mountDocuments([document]);
  await waitFor(() => expect(view.queryByText(/\b4\b/u) !== null).toBe(true));
  contradicted = 3;
  const client = clients.at(0) ?? panic("The documents mount a client");
  applyWorkspaceRealtimeQueryActions(
    client,
    getWorkspaceRealtimeQueryActions(
      {
        type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
        resourceType: RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
      },
      { workspaceId, queryClient: client },
    ),
  );
  await waitFor(() => expect(view.queryByText(/\b3\b/u) !== null).toBe(true));
  expect(boundary).toHaveBeenCalledTimes(2);
});

test("a document's claim counts follow a claim the reviewer reopens, not one they accept", async () => {
  let contradicted = 4;
  let latestReads = 0;
  const claimId = "019a0000-0000-7000-8000-000000000007";
  answerLatest(() => {
    latestReads += 1;
    return Response.json({ runs: [checkedRun(contradicted)] });
  });
  const readLatest = fetchBoundary.getMockImplementation();
  fetchBoundary.mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname.endsWith("/claim-reviews")) {
          return Response.json({ claimId, review: null });
        }
        return await (readLatest?.(request) ??
          panic("The document reads need an answer"));
      },
      { preconnect: () => undefined },
    ),
  );
  const Review = () => {
    const { recordEvent } = useClaimReviewActions({ workspaceId, runId });
    const record = recordEvent(toSafeId<"legalListClaim">(claimId));
    return (
      <>
        <button
          onClick={() =>
            detached(
              record({ kind: "status", status: "reviewed" }),
              "test.accept",
            )
          }
          type="button"
          data-testid="accept-claim"
        />
        <button
          onClick={() =>
            detached(
              record({ kind: "reopen", reason: "Checkable after all" }),
              "test.reopen",
            )
          }
          type="button"
          data-testid="reopen-claim"
        />
      </>
    );
  };
  const root = createRootRoute({ component: Outlet });
  const protectedRoute = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { id: "user-reviewer" } }),
    component: Review,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([
        createRoute({ getParentRoute: () => protectedRoute, path: "/" }),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await router.load();
  const view = mountDocuments([document], "admin", "seeded", () => (
    <RouterProvider router={router} />
  ));
  await waitFor(() => expect(view.queryByText(/\b4\b/u) !== null).toBe(true));
  const client = clients.at(0) ?? panic("The documents mount a client");
  const isSettled = () => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  };
  fireEvent.click(view.getByTestId("accept-claim"));
  await waitFor(() => expect(client.isMutating()).toBe(1));
  await waitFor(isSettled);
  expect(latestReads).toBe(1);

  contradicted = 3;
  fireEvent.click(view.getByTestId("reopen-claim"));
  await waitFor(() => expect(view.queryByText(/\b3\b/u) !== null).toBe(true));
  await waitFor(isSettled);
  expect(latestReads).toBe(2);
});
