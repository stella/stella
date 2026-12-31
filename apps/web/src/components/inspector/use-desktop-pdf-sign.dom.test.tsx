import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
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

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

GlobalRegistrator.register();
let fetchBoundary: Mock<typeof globalThis.fetch>;
const { act, cleanup, fireEvent, renderHook, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { useDesktopPdfSign } =
  await import("@/components/inspector/use-desktop-pdf-sign");
const en = (await import("@/i18n/langs/en.json")).default;
const { getAnalytics } = await import("@/lib/analytics/provider");

const copy = en.workspaces.files.pdfSigning;
const ID = "90123344-5566-7788-9900-aabbccddeeff";
const target = { entityId: ID, fieldId: ID, propertyId: ID, workspaceId: ID };

beforeEach(() => {
  fetchBoundary = spyOn(globalThis, "fetch");
});

afterEach(async () => {
  mock.restore();
  await act(async () => {
    stellaToast.close();
  });
  cleanup();
  fetchBoundary.mockReset();
});
afterAll(async () => {
  fetchBoundary.mockRestore();
  await unregisterDomEnvironment();
});

type SessionPayload = {
  closeReason: string | null;
  expiresAt: string;
  finalizedVersionNumber: number | null;
  status: string;
};

type ApiStub = {
  /** Resolves the handoff create; defaults to an immediate response. */
  handoff?: Promise<undefined> | undefined;
  readSession: () => SessionPayload;
  cancelSession?: (() => SessionPayload) | undefined;
};

const json = (payload: unknown) =>
  new Response(JSON.stringify(payload), {
    headers: { "Content-Type": "application/json" },
  });

const stubApi = ({ handoff, readSession, cancelSession }: ApiStub) => {
  const calls = { cancel: 0, handoff: 0, read: 0 };
  const expiresAt = Temporal.Now.instant().add({ minutes: 2 }).toString();
  fetchBoundary.mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("pdf-signing-handoffs")) {
          calls.handoff += 1;
          await handoff;
          return json({
            deepLinkUrl: "stella://pdf-signing",
            expiresAt,
            sessionId: ID,
          });
        }
        if (url.endsWith("/cancel") && cancelSession !== undefined) {
          calls.cancel += 1;
          return json(cancelSession());
        }
        if (url.includes("pdf-signing-sessions")) {
          calls.read += 1;
          return json(readSession());
        }
        return json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  return { calls, expiresAt };
};

const mountSign = () => {
  const connects: string[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = renderHook(
    () =>
      useDesktopPdfSign({
        connectDesktop: () => {
          connects.push("connect");
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <IntlProvider locale="en" messages={en}>
          <QueryClientProvider client={client}>
            <ToastProvider closeLabel="Close notification">
              {children}
            </ToastProvider>
          </QueryClientProvider>
        </IntlProvider>
      ),
    },
  );
  return { client, connects, ui };
};

test("the waiting toast appears before the handoff is minted, and a second press says signing is running", async () => {
  const handoff = Promise.withResolvers<undefined>();
  const { calls, expiresAt } = stubApi({
    handoff: handoff.promise,
    readSession: () => ({
      closeReason: null,
      expiresAt,
      finalizedVersionNumber: 3,
      status: "finalized",
    }),
  });
  const { client, ui } = mountSign();

  let first: Promise<void> | undefined;
  await act(async () => {
    first = ui.result.current.sign({ target });
  });
  await waitFor(() =>
    expect(document.body.textContent).toContain(copy.preparingDescription),
  );
  expect(document.body.textContent).toContain(copy.waitingTitle);
  expect(ui.result.current.isSigning).toBe(true);

  await act(async () => {
    await ui.result.current.sign({ target });
  });
  expect(document.body.textContent).toContain(copy.alreadySigningTitle);
  expect(calls.handoff).toBe(1);

  await act(async () => {
    handoff.resolve(undefined);
    await first;
  });
  expect(ui.result.current.isSigning).toBe(false);
  expect(document.body.textContent).toContain(copy.signedTitle);
  client.clear();
});

test("a handoff the desktop app never picked up says it may not be connected and offers connect and retry", async () => {
  const { calls, expiresAt } = stubApi({
    readSession: () => ({
      closeReason: null,
      expiresAt,
      finalizedVersionNumber: null,
      status: "expired",
    }),
  });
  const { client, connects, ui } = mountSign();

  await act(async () => {
    await ui.result.current.sign({ target });
  });
  expect(document.body.textContent).toContain(copy.notPickedUpTitle);
  expect(document.body.textContent).toContain(copy.notPickedUpDescription);
  expect(document.body.textContent).not.toContain(copy.expiredDescription);

  fireEvent.click(
    screen.getByRole("button", {
      name: en.workspaces.files.desktopGate.connect,
    }),
  );
  expect(connects).toEqual(["connect"]);

  fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
  await waitFor(() => expect(calls.handoff).toBe(2));
  await waitFor(() => expect(ui.result.current.isSigning).toBe(false));
  client.clear();
});

test("the waiting toast cancels the session from the browser and offers to connect", async () => {
  let cancelled = false;
  const { calls, expiresAt } = stubApi({
    readSession: () => ({
      closeReason: cancelled ? "user_cancelled" : null,
      expiresAt,
      finalizedVersionNumber: null,
      status: cancelled ? "cancelled" : "open",
    }),
    cancelSession: () => {
      cancelled = true;
      return {
        closeReason: "user_cancelled",
        expiresAt,
        finalizedVersionNumber: null,
        status: "cancelled",
      };
    },
  });
  const { client, connects, ui } = mountSign();

  let signing: Promise<void> | undefined;
  await act(async () => {
    signing = ui.result.current.sign({ target });
  });
  const connect = await screen.findByRole("button", {
    name: copy.notOpeningConnect,
  });
  fireEvent.click(connect);
  expect(connects).toEqual(["connect"]);

  fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));
  await waitFor(() => expect(calls.cancel).toBe(1));
  await act(async () => {
    await signing;
  });
  expect(document.body.textContent).toContain(copy.cancelledTitle);
  expect(document.body.textContent).not.toContain(
    copy.cancelledUserDescription,
  );
  expect(screen.queryByRole("button", { name: en.common.cancel })).toBeNull();
  expect(ui.result.current.isSigning).toBe(false);
  client.clear();
});

test("a cancel request that fails while the session waits offers Cancel again", async () => {
  let cancelled = false;
  let cancelAttempts = 0;
  const { calls, expiresAt } = stubApi({
    readSession: () => ({
      closeReason: cancelled ? "user_cancelled" : null,
      expiresAt,
      finalizedVersionNumber: null,
      status: cancelled ? "cancelled" : "open",
    }),
    cancelSession: () => {
      cancelAttempts += 1;
      if (cancelAttempts === 1) {
        throw new TypeError("Failed to fetch");
      }
      cancelled = true;
      return {
        closeReason: "user_cancelled",
        expiresAt,
        finalizedVersionNumber: null,
        status: "cancelled",
      };
    },
  });
  const { client, ui } = mountSign();

  let signing: Promise<void> | undefined;
  await act(async () => {
    signing = ui.result.current.sign({ target });
  });
  fireEvent.click(
    await screen.findByRole("button", { name: en.common.cancel }),
  );
  // The failure shows as its own notice beside the waiting toast.
  await waitFor(() =>
    expect(document.querySelectorAll('[data-slot="toast-title"]').length).toBe(
      2,
    ),
  );
  expect(calls.cancel).toBe(1);
  expect(document.body.textContent).toContain(copy.waitingTitle);

  fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));
  await waitFor(() => expect(calls.cancel).toBe(2));
  await act(async () => {
    await signing;
  });
  expect(document.body.textContent).toContain(copy.cancelledTitle);
  client.clear();
});

test("a failing status read ends in a visible error and frees the action", async () => {
  stubApi({
    readSession: () => {
      throw new Error("unreadable");
    },
  });
  const { client, ui } = mountSign();

  await act(async () => {
    await ui.result.current.sign({ target });
  });
  expect(document.body.textContent).toContain(copy.statusUnavailableTitle);
  expect(document.body.textContent).not.toContain(copy.waitingTitle);
  expect(ui.result.current.isSigning).toBe(false);
  client.clear();
});

test("a browser cancel that loses to a desktop rejection keeps its reason", async () => {
  const rejected = {
    closeReason: "certificate_rejected",
    expiresAt: "",
    finalizedVersionNumber: null,
    status: "cancelled",
  } as const;
  let settled = false;
  const { calls, expiresAt } = stubApi({
    readSession: () =>
      settled
        ? { ...rejected, expiresAt }
        : {
            closeReason: null,
            expiresAt,
            finalizedVersionNumber: null,
            status: "open",
          },
    cancelSession: () => {
      settled = true;
      return { ...rejected, expiresAt };
    },
  });
  const { client, ui } = mountSign();

  let signing: Promise<void> | undefined;
  await act(async () => {
    signing = ui.result.current.sign({ target });
  });
  fireEvent.click(
    await screen.findByRole("button", { name: en.common.cancel }),
  );
  await waitFor(() => expect(calls.cancel).toBe(1));
  await act(async () => {
    await signing;
  });
  expect(document.body.textContent).toContain(
    copy.cancelledCertificateDescription,
  );
  expect(ui.result.current.isSigning).toBe(false);
  client.clear();
});

test("revoking authority while handoff creation is pending prevents deep-link launch", async () => {
  window.location.href = "http://localhost/signing-authority-test";
  const handoff = Promise.withResolvers<undefined>();
  const { expiresAt } = stubApi({
    handoff: handoff.promise,
    readSession: () => ({
      closeReason: null,
      expiresAt,
      finalizedVersionNumber: 1,
      status: "finalized",
    }),
  });
  const { client, ui } = mountSign();
  let current = true;
  let signing: Promise<void> | undefined;

  await act(async () => {
    signing = ui.result.current.sign({ authority: () => current, target });
  });
  current = false;
  await act(async () => {
    handoff.resolve(undefined);
    await signing;
  });

  expect(window.location.href).not.toContain("stella://pdf-signing");
  await waitFor(() => {
    expect(document.body.textContent).not.toContain(copy.waitingTitle);
  });
  client.clear();
});

test("a handoff failure after authority is revoked closes the toast without a failure notice", async () => {
  const handoff = Promise.withResolvers<undefined>();
  fetchBoundary.mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("pdf-signing-handoffs")) {
          await handoff.promise;
          return new Response(JSON.stringify({ error: "unavailable" }), {
            headers: { "Content-Type": "application/json" },
            status: 503,
          });
        }
        return json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const { client, ui } = mountSign();
  let current = true;
  let signing: Promise<void> | undefined;

  await act(async () => {
    signing = ui.result.current.sign({ authority: () => current, target });
  });
  expect(document.body.textContent).toContain(copy.waitingTitle);
  current = false;
  await act(async () => {
    handoff.resolve(undefined);
    await signing;
  });

  await waitFor(() => {
    expect(document.body.textContent).not.toContain(copy.waitingTitle);
  });
  expect(document.body.textContent).not.toContain(copy.startFailedTitle);
  client.clear();
});

test("a start refusal the hook explains shows its reason as a notice", async () => {
  fetchBoundary.mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("pdf-signing-handoffs")) {
          return Response.json(
            { code: "pdf_signing_in_progress", message: "Refused" },
            { status: 409 },
          );
        }
        return json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const capture = spyOn(getAnalytics(), "captureError");
  const { client, ui } = mountSign();

  await act(async () => {
    await ui.result.current.sign({ target });
  });

  await waitFor(() => {
    expect(document.body.textContent).toContain(copy.inProgressDescription);
  });
  expect(document.body.textContent).toContain(copy.startFailedTitle);
  expect(capture).not.toHaveBeenCalled();
  expect(ui.result.current.isSigning).toBe(false);
  client.clear();
});

test("a start failure the hook cannot explain takes the error path", async () => {
  fetchBoundary.mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("pdf-signing-handoffs")) {
          return Response.json({ message: "Unavailable" }, { status: 503 });
        }
        return json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const capture = spyOn(getAnalytics(), "captureError");
  const { client, ui } = mountSign();

  await act(async () => {
    await ui.result.current.sign({ target });
  });

  await waitFor(() => {
    expect(document.body.textContent).toContain(copy.startFailedTitle);
  });
  expect(capture).toHaveBeenCalled();
  client.clear();
});

test("retry retained after expiry says signing is cancelled once authority is revoked", async () => {
  const { calls, expiresAt } = stubApi({
    readSession: () => ({
      closeReason: null,
      expiresAt,
      finalizedVersionNumber: null,
      status: "expired",
    }),
  });
  const { client, ui } = mountSign();
  let current = true;

  await act(async () => {
    await ui.result.current.sign({ authority: () => current, target });
  });
  current = false;
  fireEvent.click(screen.getByRole("button", { name: en.common.retry }));

  expect(
    await screen.findAllByText(en.workspaces.files.pdfSigning.cancelledTitle),
  ).not.toBeEmpty();
  await waitFor(() => expect(ui.result.current.isSigning).toBe(false));
  expect(calls.handoff).toBe(1);
  client.clear();
});
