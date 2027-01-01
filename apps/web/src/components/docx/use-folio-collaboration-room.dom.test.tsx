import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import { Awareness } from "y-protocols/awareness";
import { type Doc, XmlElement } from "yjs";

import { FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE } from "@stll/api-contract/folio-collab";
import { BatchRejection } from "@stll/docx-core/ops";
import { CanonicalCollaborationError } from "@stll/folio-core/controller/canonicalCollaboration";
import * as canonicalRoom from "@stll/folio-core/controller/canonicalYjsRoom";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { sha256Hex } from "@stll/sha256/browser";
import { createTestState } from "@stll/test-state";

const testState = createTestState({ file: import.meta.path, config: {} });
registerDomEnvironment({ url: "http://localhost:3000/editor" });
testState.setEnv("VITE_COLLAB_URL", "ws://localhost:3002");

type ProviderOptions = {
  document: Doc;
  onAuthenticated: (event: { scope: "readonly" | "read-write" }) => void;
  onAuthenticationFailed: (event: { reason: string }) => void;
  onClose: (event: { event: { code: number } }) => void;
  onStatus: (event: { status: string }) => void;
  onSynced: (event: { state: boolean }) => void;
};

/** The room's connection, in sync from the start. */
class SyncedProvider {
  static latest: SyncedProvider | null = null;
  readonly awareness: Awareness;
  readonly connect = mock(async () => await Promise.resolve());
  readonly disconnect = mock(() => undefined);
  readonly flushPendingUpdates = () => undefined;
  readonly options: ProviderOptions;
  readonly sendStateless = () => undefined;
  readonly configuration = { websocketProvider: { status: "connected" } };
  isSynced = true;
  constructor(options: ProviderOptions) {
    this.options = options;
    this.awareness = new Awareness(options.document);
    SyncedProvider.latest = this;
  }
  destroy() {
    this.awareness.destroy();
  }
  /** The socket reports a close after `disconnect` returned, in this order. */
  deliverClose(code: number) {
    this.options.onClose({ event: { code } });
    this.configuration.websocketProvider.status = "disconnected";
    this.options.onStatus({ status: "disconnected" });
    this.isSynced = false;
  }
}
const latestProvider = () =>
  SyncedProvider.latest ?? panic("No room connection was opened");

await mock.module("@hocuspocus/provider", () => ({
  HocuspocusProvider: SyncedProvider,
  WebSocketStatus: { Connecting: "connecting", Disconnected: "disconnected" },
}));

const SEED_URL = "https://files.example.test/seed.docx";
const server: {
  /** Holds a join back until it resolves. */
  joinGate: Promise<undefined> | null;
  joinSignal: AbortSignal | null;
  joins: number;
  joinStatus: number;
  seedReceipts: number;
  shouldSeed: boolean;
} = {
  joinGate: null,
  joinSignal: null,
  joins: 0,
  joinStatus: 200,
  seedReceipts: 0,
  shouldSeed: false,
};
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    await Promise.resolve();
    const { url } = new Request(input, init);
    if (url === SEED_URL) {
      return new Response(new Uint8Array([1, 2, 3]));
    }
    if (new URL(url).pathname.endsWith("/folio-collab-rooms/join")) {
      server.joins += 1;
      server.joinSignal = init?.signal ?? null;
      await server.joinGate;
      if (server.joinStatus !== 200) {
        return Response.json({}, { status: server.joinStatus });
      }
      return Response.json({
        generation: 1,
        roomId: "room-1",
        roomName: "room-1",
        seedDownloadUrl: SEED_URL,
        shouldSeed: server.shouldSeed,
        snapshotRecovery: "none",
        token: "token",
        tokenExpiresAt: "2999-01-01T00:00:00.000Z",
      });
    }
    if (new URL(url).pathname.endsWith("/snapshot/seed")) {
      server.seedReceipts += 1;
      return Response.json({}, { status: 500 });
    }
    throw new TypeError(`Unexpected request: ${url}`);
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { useRef } = await import("react");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { createEmptyDocument } = await import("@stll/folio-react");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { IntlProvider } = await import("use-intl");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { signInAfterSaving } = await import("@/lib/account/session-change");
const { SAVE_ANSWER_WAIT_MS } = await import("@/hooks/open-work");
const { OpenWorkQuestion } = await import("@/routes/-open-work-question");
const { resolveDocxDocumentStatus } =
  await import("./docx-document-status.logic");
const { useFolioCollaborationRoom } =
  await import("./use-folio-collaboration-room");

const messages = await loadLocaleMessages("en");

afterEach(async () => {
  SyncedProvider.latest = null;
  restoreRealTimers();
  await act(async () => stellaToast.dismiss());
  cleanup();
  server.joinGate = null;
  server.joinSignal = null;
  server.joins = 0;
  server.joinStatus = 200;
  server.seedReceipts = 0;
  server.shouldSeed = false;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type RoomState = ReturnType<typeof useFolioCollaborationRoom>["state"];

const openRoom = async (openedAs: "readOnly" | "synced" = "synced") => {
  const seen: RoomState[] = [];
  const SharedDocument = () => {
    const hasSessionChangesRef = useRef(false);
    const { state } = useFolioCollaborationRoom({
      hasSessionChangesRef,
      enabled: true,
      entityId: "entity-1",
      propertyId: "property-1",
      user: { id: "ada", image: null, name: "Ada" },
      workspaceId: "matter-1",
    });
    useExternalSyncEffect(() => {
      seen.push(state);
    }, [state]);
    return (
      <>
        <p>{state.status}</p>
        <button type="button" onClick={() => signInAfterSaving("/editor")}>
          {messages.session.signIn}
        </button>
        <OpenWorkQuestion />
      </>
    );
  };
  const router = createRouter({
    routeTree: createRootRoute({ component: SharedDocument }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <RouterProvider router={router} />
      <ToastProvider closeLabel="Close notification" />
    </IntlProvider>,
  );
  await screen.findByText("connecting");
  await waitFor(() => latestProvider());
  act(() => latestProvider().options.onAuthenticated({ scope: "read-write" }));
  await screen.findByText(openedAs);
  // The page shows a state before its effects have run.
  const room = await waitFor(
    () => seen.at(-1)?.room ?? panic("The document is not in its room"),
  );
  return {
    provider: latestProvider(),
    room,
    /** What the editor tells the room is not confirmed yet. */
    report: (batches: number) =>
      room.collaboration.onEvent?.({ type: "pending", batches }),
  };
};

test("a slow document confirmation waits for a new click to open sign-in", async () => {
  const { report } = await openRoom();
  const open = spyOn(window, "open").mockReturnValue(null);
  try {
    act(() => report(1));
    jest.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByText(messages.session.signIn));
    });
    await act(async () => {
      jest.advanceTimersByTime(6000);
    });
    screen.getByText(messages.common.saving);
    expect(open).not.toHaveBeenCalled();
    await act(async () => {
      report(0);
    });
    restoreRealTimers();
    screen.getByText(messages.common.saved);
    expect(open).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByText(messages.auth.sso.signInAnotherWay));
    });
    expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
      "/auth?reauth=1&redirectTo=%2Feditor",
      "_blank",
    ]);
  } finally {
    open.mockRestore();
  }
});

test("an unanswered document save keeps sign-in closed and offers a retry", async () => {
  const { report } = await openRoom();
  const open = spyOn(window, "open").mockReturnValue(null);
  try {
    act(() => report(1));
    jest.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByText(messages.session.signIn));
    });
    await act(async () => {
      jest.advanceTimersByTime(SAVE_ANSWER_WAIT_MS);
    });
    screen.getByText(messages.session.otherOrganization.unsaved);
    expect(open).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByText(messages.common.retry));
    });
    await act(async () => {
      jest.advanceTimersByTime(6000);
    });
    screen.getByText(messages.common.saving);
    await act(async () => {
      report(0);
    });
    restoreRealTimers();
    screen.getByText(messages.common.saved);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByText("synced")).toBeTruthy();
  } finally {
    open.mockRestore();
  }
});

test("the last words of a shared document are confirmed before the session changes", async () => {
  const { report } = await openRoom();
  act(() => report(1));

  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.common.saving);
  expect(change).not.toHaveBeenCalled();
  expect(
    screen.queryByText(messages.common.leaveUnsavedDescription),
  ).toBeNull();

  act(() => report(0));
  expect(await outcome).toEqual({ type: "ran", result: "changed" });
  expect(
    screen.queryByText(messages.common.leaveUnsavedDescription),
  ).toBeNull();
  await waitFor(() =>
    expect(screen.queryByText(messages.common.saving) === null).toBe(true),
  );
});

test("room sync does not promise a saved document version", async () => {
  const { room } = await openRoom();
  expect(
    resolveDocxDocumentStatus({
      autosaveStatus: "synced",
      collaborationState: { status: "synced", room },
      isFinishing: false,
      isLoadingDraft: false,
      isUnlocked: true,
    }),
  ).toBe("synced");
});

test("a shared document with every edit confirmed holds nothing back", async () => {
  await openRoom();
  const change = mock(async () => await Promise.resolve("changed"));
  expect(await settleBeforeSessionChange(change)).toEqual({
    type: "ran",
    result: "changed",
  });
});

const stopRoom = (room: NonNullable<RoomState["room"]>) =>
  room.collaboration.onEvent?.({
    type: "stopped",
    error: new CanonicalCollaborationError({
      reason: "diverged",
      message: "The room moved on without this editor.",
    }),
  });

test("a failed document save keeps the document and offers retry without opening sign-in", async () => {
  const { report, room } = await openRoom();
  const open = spyOn(window, "open").mockReturnValue(null);
  const shown = spyOn(stellaToast, "add");
  try {
    act(() => report(1));
    fireEvent.click(screen.getByText(messages.session.signIn));
    await screen.findByText(messages.common.saving);
    act(() => stopRoom(room));
    await waitFor(() =>
      expect(shown.mock.calls.at(-1)?.[0].title).toBe(
        messages.session.otherOrganization.unsaved,
      ),
    );
    expect(shown.mock.calls.at(-1)?.[0].action?.label).toBe(
      messages.common.retry,
    );
    expect(open).not.toHaveBeenCalled();
    screen.getByText("kept");
  } finally {
    open.mockRestore();
    shown.mockRestore();
  }
});

test("a stopped room stays unavailable when its connection closes afterwards", async () => {
  const { provider, room } = await openRoom();
  act(() => stopRoom(room));
  expect(provider.disconnect).toHaveBeenCalledTimes(1);
  screen.getByText("unavailable");

  act(() => provider.deliverClose(1000));
  screen.getByText("unavailable");
});

test("a stopped room is not joined again by a late generation retry or refusal", async () => {
  const { provider, room } = await openRoom();
  act(() => provider.options.onAuthenticated({ scope: "read-write" }));
  act(() => stopRoom(room));
  act(() => {
    provider.deliverClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE);
    provider.options.onAuthenticationFailed({ reason: "permission-denied" });
  });
  // A rejoin starts by disconnecting once more.
  expect(provider.disconnect).toHaveBeenCalledTimes(1);
  screen.getByText("unavailable");
});

test("an edit the room refuses is reported undone only when its text is gone", async () => {
  const { room } = await openRoom();
  const shown = spyOn(stellaToast, "add");
  const refusal = {
    type: "localEditRefused",
    opId: "edit-1",
    reason: new BatchRejection({ message: "Refused", reason: "blockConflict" }),
    ops: [],
  } as const;
  try {
    act(() => room.collaboration.onEvent?.({ ...refusal, textReturned: true }));
    expect(shown).not.toHaveBeenCalled();
    act(() => room.collaboration.onEvent?.(refusal));
    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown.mock.calls.at(0)?.[0].title).toBe(
      messages.folio.collaborationEditRefused,
    );
  } finally {
    shown.mockRestore();
  }
});

/** Opens the room as its editor does. */
const connect = ({ collaboration }: NonNullable<RoomState["room"]>) =>
  collaboration.connect({
    document: createEmptyDocument(),
    snapshot: collaboration.snapshot,
  });

/** Opens the room, and hands out what it reports its errors to. */
const connectAndFail = (room: NonNullable<RoomState["room"]>) => {
  const opened = spyOn(canonicalRoom, "openCanonicalYjsRoom");
  try {
    connect(room);
    const onError =
      opened.mock.calls.at(0)?.[0].onError ??
      panic("The room was opened without an error report");
    return (reason: canonicalRoom.CanonicalYjsRoomError["reason"]) =>
      onError(
        new canonicalRoom.CanonicalYjsRoomError({
          message: "The room refused.",
          reason,
        }),
      );
  } finally {
    opened.mockRestore();
  }
};

test("a room that holds only an older document is kept on screen and its connection ended", async () => {
  const { provider, room } = await openRoom();
  provider.options.document
    .getXmlFragment("prosemirror")
    .insert(0, [new XmlElement("paragraph")]);
  act(() => {
    connect(room);
  });
  expect(provider.disconnect).toHaveBeenCalledTimes(1);
  screen.getByText("kept");
});

test("a room whose authority stopped keeps an edit it never confirmed", async () => {
  const { provider, report, room } = await openRoom();
  act(() => report(1));
  const fail = connectAndFail(room);
  act(() => fail("authorityStopped"));
  expect(provider.disconnect).toHaveBeenCalledTimes(1);
  screen.getByText("kept");

  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.session.unfinishedWork);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
});

test("an edit of a failed submission stays unconfirmed until it is taken back", async () => {
  const { provider, report, room } = await openRoom();
  act(() => report(1));
  const fail = connectAndFail(room);
  act(() => fail("submissionFailed"));
  expect(provider.disconnect).not.toHaveBeenCalled();
  screen.getByText("synced");

  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.common.saving);
  expect(change).not.toHaveBeenCalled();

  act(() => report(0));
  expect(await outcome).toEqual({ type: "ran", result: "changed" });
  await waitFor(() =>
    expect(screen.queryByText(messages.common.saving) === null).toBe(true),
  );
});

const BACKOFF_ROUNDS = 1000;

/** Fires every backoff as it is set; the digest lets pending replies arrive. */
const passBackoffUntil = async (status: RoomState["status"]) => {
  for (let round = 0; round < BACKOFF_ROUNDS; round += 1) {
    if (screen.queryByText(status) !== null) {
      return;
    }
    await act(async () => {
      jest.advanceTimersByTime(10_000);
      await sha256Hex(new Uint8Array(1));
    });
  }
  panic(`The room never became ${status}`);
};

test("a room whose seed receipt failed stays unavailable when its connection closes afterwards", async () => {
  server.shouldSeed = true;
  const { provider, room } = await openRoom("readOnly");
  jest.useFakeTimers();
  act(() => room.collaboration.onEvent?.({ type: "synced", rev: 0 }));
  await passBackoffUntil("unavailable");
  expect(server.seedReceipts).toBe(5);

  act(() => provider.deliverClose(1000));
  screen.getByText("unavailable");
});

test("a room left behind by its generation is joined and connected again", async () => {
  const { provider } = await openRoom();
  act(() => provider.options.onAuthenticated({ scope: "read-write" }));
  act(() => provider.deliverClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE));
  expect(provider.disconnect).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(provider.connect).toHaveBeenCalledTimes(1));
  expect(server.joins).toBe(2);
  screen.getByText("reconnecting");

  act(() => {
    provider.options.onAuthenticated({ scope: "read-write" });
    provider.options.onSynced({ state: true });
  });
  screen.getByText("synced");
});

test("a room that stops while it is joined again gives the join up", async () => {
  const { provider, room } = await openRoom();
  const join = Promise.withResolvers<undefined>();
  server.joinGate = join.promise;
  act(() => provider.deliverClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE));
  await waitFor(() => expect(server.joins).toBe(2));
  expect(server.joinSignal?.aborted).toBe(false);
  act(() => stopRoom(room));
  expect(server.joinSignal?.aborted).toBe(true);

  await act(async () => {
    join.resolve(undefined);
    await join.promise;
  });
  expect(provider.connect).not.toHaveBeenCalled();
  screen.getByText("unavailable");
});

test("edits a stopped room never confirmed are asked about before the session changes", async () => {
  const { provider, report, room } = await openRoom();
  act(() => report(1));
  act(() => stopRoom(room));
  act(() => provider.deliverClose(1000));

  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.session.unfinishedWork);
  expect(screen.queryByText(messages.common.saving)).toBeNull();
  expect(change).not.toHaveBeenCalled();

  fireEvent.click(
    screen.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
  screen.getByText("kept");
});

test("a session change waiting for a room that stops is asked about at once", async () => {
  const { report, room } = await openRoom();
  act(() => report(1));
  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.common.saving);

  act(() => stopRoom(room));
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.common.goBackToEditing,
    }),
  );
  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
  screen.getByText("kept");
});

test("an edit of a person the room refused is asked about before the session changes", async () => {
  const { provider, report } = await openRoom();
  act(() => report(1));
  server.joinStatus = 403;
  act(() => provider.deliverClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE));
  await screen.findByText("readOnly");

  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.session.unfinishedWork);
  expect(screen.queryByText(messages.common.saving)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  expect(await outcome).toEqual({ type: "stayed" });
  expect(change).not.toHaveBeenCalled();
});

test("a stopped room that never confirmed an edit keeps its document", async () => {
  const { report, room } = await openRoom();
  act(() => report(1));
  act(() => stopRoom(room));
  screen.getByText("kept");

  // The person goes on from here; a new connection opens the room again.
  await act(async () => await room.openCurrentVersion());
  await screen.findByText("connecting");
  expect(server.joins).toBe(2);
});

test("a room that failed to store its first state keeps an edit it never confirmed", async () => {
  server.shouldSeed = true;
  const { report, room } = await openRoom("readOnly");
  jest.useFakeTimers();
  act(() => report(1));
  act(() => room.collaboration.onEvent?.({ type: "synced", rev: 0 }));
  await passBackoffUntil("kept");
});
