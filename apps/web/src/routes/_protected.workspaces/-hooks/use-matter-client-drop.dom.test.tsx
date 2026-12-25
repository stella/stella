import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AcceptedMatterClientDrop } from "@/routes/_protected.workspaces/-components/matter-client-drop.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const originalUrl = import.meta.env["VITE_API_URL"];
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

type Assignment = { clientId: string; expectedClientId: string | null };
type Call = {
  assignment: Assignment;
  answer: (response: Response) => void;
};
let calls: Call[] = [];
const isAssignment = (body: unknown): body is Assignment =>
  typeof body === "object" &&
  body !== null &&
  "clientId" in body &&
  "expectedClientId" in body;

// Only the move is answered, by the test; every other request is refused.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (
      request.method === "POST" &&
      new URL(request.url).pathname === "/v1/workspaces/matter-lease"
    ) {
      const assignment: unknown = await request.json();
      if (!isAssignment(assignment)) {
        throw new TypeError("Expected a client assignment");
      }
      const { promise, resolve } = Promise.withResolvers<Response>();
      calls.push({ assignment, answer: resolve });
      return await promise;
    }
    return Response.json({ message: "No session" }, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const messages = (await import("@/i18n/langs/en.json")).default;
const { useUpdateWorkspace } = await import("@/lib/workspaces/mutations");
const { useMatterClientDropState } = await import("./use-matter-client-drop");

const MOVE = {
  type: "move",
  matterId: "matter-lease",
  matterName: "Lease review",
  clientId: "client-next",
  clientName: "Next client",
  previousClientId: "client-previous",
} as const satisfies AcceptedMatterClientDrop;

const titles = () =>
  [...document.querySelectorAll('[data-slot="toast-title"]')].map(
    (node) => node.textContent,
  );
const undoButton = () =>
  document.querySelector<HTMLButtonElement>('[data-slot="toast-action"]');

const mount = () => {
  let currentClientId: string | null = MOVE.previousClientId;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const app = router.createRouter({
    history: router.createMemoryHistory(),
    routeTree: router.createRootRoute(),
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <router.RouterContextProvider router={app}>
        <IntlProvider locale="en" messages={messages}>
          <ToastProvider closeLabel="Close notification">
            {children}
          </ToastProvider>
        </IntlProvider>
      </router.RouterContextProvider>
    </QueryClientProvider>
  );
  const { result } = renderHook(
    () => useMatterClientDropState(useUpdateWorkspace()),
    { wrapper },
  );
  /** The nth move the window sent, once it is on its way. */
  const sent = async (index: number): Promise<Call> => {
    await waitFor(() => expect(calls).toHaveLength(index + 1));
    const call = calls.at(index);
    if (call === undefined) {
      throw new TypeError("Expected a pending client assignment");
    }
    return call;
  };
  const answered = async (call: Call, response: Response, title: string) => {
    call.answer(response);
    await waitFor(() => expect(titles()).toContain(title));
  };
  const succeed = async (call: Call) => {
    const before = titles().length;
    call.answer(new Response(null, { status: 204 }));
    await waitFor(() => expect(titles().length).toBeGreaterThan(before));
  };
  const fail = async (call: Call) =>
    await answered(
      call,
      Response.json({ message: "Private failure" }, { status: 500 }),
      messages.errors.actionFailed,
    );
  const apply = async (call: Call) => {
    if (call.assignment.expectedClientId !== currentClientId) {
      await answered(
        call,
        Response.json(
          { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Client changed" },
          { status: 409 },
        ),
        messages.errors.apiCodes.versionConflict,
      );
      return;
    }
    currentClientId = call.assignment.clientId;
    await succeed(call);
  };
  return {
    result,
    sent,
    succeed,
    fail,
    apply,
    currentClientId: () => currentClientId,
  };
};

afterEach(async () => {
  await act(async () => {
    stellaToast.dismiss();
  });
  cleanup();
  calls = [];
  resetUserErrorReportDedupeForTests();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) {
    Reflect.deleteProperty(import.meta.env, "VITE_API_URL");
  } else {
    Object.assign(import.meta.env, { VITE_API_URL: originalUrl });
  }
  await unregisterDomEnvironment();
});

test("a moved matter offers Undo and sends its original client", async () => {
  const harness = mount();
  act(() => {
    harness.result.current.onMatterDrop(MOVE);
  });
  const move = await harness.sent(0);
  expect(move.assignment).toEqual({
    clientId: MOVE.clientId,
    expectedClientId: MOVE.previousClientId,
  });
  await harness.succeed(move);
  const undo = undoButton();
  expect(undo?.textContent).toBe(messages.common.undo);
  if (!undo) {
    throw new TypeError("Expected an Undo toast action");
  }
  act(() => {
    fireEvent.click(undo);
  });
  const back = await harness.sent(1);
  expect(back.assignment).toEqual({
    clientId: MOVE.previousClientId,
    expectedClientId: MOVE.clientId,
  });
  await harness.fail(back);
});

test("a failed forward move shows one error without offering Undo", async () => {
  const harness = mount();
  act(() => {
    harness.result.current.onMatterDrop(MOVE);
  });
  await harness.fail(await harness.sent(0));
  expect(undoButton()).toBeNull();
  expect(titles()).toEqual([messages.errors.actionFailed]);
});

test("promoting a personal matter applies at once and offers no Undo", async () => {
  const harness = mount();
  act(() => {
    harness.result.current.onMatterDrop({
      type: "promote",
      matterId: MOVE.matterId,
      matterName: MOVE.matterName,
      clientId: MOVE.clientId,
      clientName: MOVE.clientName,
    });
  });
  const promotion = await harness.sent(0);
  expect(promotion.assignment).toEqual({
    clientId: MOVE.clientId,
    expectedClientId: null,
  });
  await harness.succeed(promotion);
  expect(undoButton()).toBeNull();
  expect(titles().at(0)).toContain(MOVE.matterName);
});

test("Undo from an earlier move cannot replace a newer client assignment", async () => {
  const harness = mount();
  act(() => harness.result.current.onMatterDrop(MOVE));
  await harness.apply(await harness.sent(0));
  const earlierUndo = undoButton();
  if (!earlierUndo) {
    throw new TypeError("Expected the first move's Undo action");
  }
  act(() =>
    harness.result.current.onMatterDrop({
      ...MOVE,
      previousClientId: MOVE.clientId,
      clientId: "client-third",
      clientName: "Third client",
    }),
  );
  await harness.apply(await harness.sent(1));
  expect(harness.currentClientId()).toBe("client-third");
  act(() => {
    fireEvent.click(earlierUndo);
  });
  const undone = await harness.sent(2);
  expect(undone.assignment).toEqual({
    clientId: MOVE.previousClientId,
    expectedClientId: MOVE.clientId,
  });
  await harness.apply(undone);
  expect(harness.currentClientId()).toBe("client-third");
});
