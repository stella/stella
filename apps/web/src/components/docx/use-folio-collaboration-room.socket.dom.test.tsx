/**
 * The room over the real provider: only the socket and the API are stood in
 * for, so what `connect` and `disconnect` do to a socket is the library's own.
 */
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { Doc, encodeStateAsUpdate } from "yjs";

import {
  FOLIO_COLLAB_FLUSH_RESPONSE_TYPE,
  FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE,
} from "@stll/api-contract/folio-collab";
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

const ROOM_NAME = "room-1";
const MESSAGE = { sync: 0, auth: 2, stateless: 5 } as const;
const SYNC_STEP = { one: 0, two: 1 } as const;
const PERMISSION_DENIED = 1;
const AUTHENTICATED = 2;

/** The wire's strings: a one-byte length covers every message sent here. */
const wireString = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return bytes.length < 128
    ? [bytes.length, ...bytes]
    : [(bytes.length % 128) + 128, Math.floor(bytes.length / 128), ...bytes];
};

type Server = {
  /** How the collaboration server answers an authentication. */
  authentication: "accepted" | "refused" | "unanswered";
  /** Keeps a socket this side closed from reporting it, as a slow peer does. */
  holdsClose: boolean;
  /** What the test let pass so far on its fake clock. */
  elapsedMs: number;
  joins: number;
  joinedAt: number[];
  generation: number;
  joinStatus: number;
  /** What the next receipt is answered with, and what holds from then on. */
  receiptAnswer: {
    status: number;
    after: Partial<Pick<Server, "generation" | "shouldSeed">>;
  } | null;
  receipts: string[];
  shouldSeed: boolean;
  turnedAwayAt: number;
  /** How many more joins come to nothing after they were granted, and how. */
  turnsAway: { by: "close" | "receipt" | "refusal"; times: number };
};
const newServer = (): Server => ({
  authentication: "accepted",
  holdsClose: false,
  elapsedMs: 0,
  joins: 0,
  joinedAt: [],
  generation: 1,
  joinStatus: 200,
  receiptAnswer: null,
  receipts: [],
  shouldSeed: false,
  turnedAwayAt: 0,
  turnsAway: { by: "close", times: 0 },
});
let server = newServer();

type SocketListener = (event: unknown) => void;

class RoomSocket {
  static opened: RoomSocket[] = [];
  static readonly OPEN = 1;
  binaryType = "arraybuffer";
  identifier = 0;
  authenticated = false;
  readyState = 0;
  readonly listeners = new Map<string, Set<SocketListener>>();
  constructor() {
    RoomSocket.opened.push(this);
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = RoomSocket.OPEN;
        this.emit("open", {});
      }
    });
  }
  addEventListener(name: string, listener: SocketListener) {
    const listeners = this.listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }
  removeEventListener(name: string, listener: SocketListener) {
    this.listeners.get(name)?.delete(listener);
  }
  emit(name: string, event: unknown) {
    for (const listener of [...(this.listeners.get(name) ?? [])]) {
      listener(event);
    }
  }
  close() {
    if (this.readyState > RoomSocket.OPEN) {
      return;
    }
    this.readyState = 2;
    if (!server.holdsClose) {
      queueMicrotask(() => this.finishClose(1000));
    }
  }
  finishClose(code: number) {
    this.readyState = 3;
    this.emit("close", { code, reason: "" });
  }
  reply(...message: number[]) {
    const data = new Uint8Array([...wireString(ROOM_NAME), ...message]);
    this.emit("message", { data: data.buffer });
  }
  replyWithContents() {
    const update = encodeStateAsUpdate(new Doc());
    this.reply(MESSAGE.sync, SYNC_STEP.two, update.length, ...update);
  }
  send(message: Uint8Array) {
    const [type, detail] = message.subarray(wireString(ROOM_NAME).length);
    if (
      type === MESSAGE.auth &&
      server.turnsAway.by !== "receipt" &&
      server.turnsAway.times > 0
    ) {
      server.turnsAway.times -= 1;
      server.turnedAwayAt = server.elapsedMs;
      if (server.turnsAway.by === "close") {
        this.finishClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE);
      } else {
        this.reply(
          MESSAGE.auth,
          PERMISSION_DENIED,
          ...wireString("permission-denied"),
        );
      }
      return;
    }
    if (type === MESSAGE.auth) {
      this.authenticated = server.authentication === "accepted";
      if (server.authentication !== "unanswered") {
        this.reply(
          MESSAGE.auth,
          ...(this.authenticated
            ? [AUTHENTICATED, ...wireString("read-write")]
            : [PERMISSION_DENIED, ...wireString("permission-denied")]),
        );
      }
      return;
    }
    // The server holds everything else back until it accepted the connection.
    if (!this.authenticated) {
      return;
    }
    if (type === MESSAGE.sync && detail === SYNC_STEP.one) {
      this.replyWithContents();
    } else if (type === MESSAGE.stateless) {
      const requestId = /"requestId":"([^"]+)"/u
        .exec(new TextDecoder().decode(message))
        ?.at(1);
      this.reply(
        MESSAGE.stateless,
        ...wireString(
          JSON.stringify({
            type: FOLIO_COLLAB_FLUSH_RESPONSE_TYPE,
            requestId,
            snapshotRevision: 1,
          }),
        ),
      );
    }
  }
}
const latestSocket = () =>
  RoomSocket.opened.at(-1) ?? panic("No socket was opened");

Object.defineProperty(globalThis, "WebSocket", {
  configurable: true,
  value: RoomSocket,
  writable: true,
});

const SEED_URL = "https://files.example.test/seed.docx";
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    await Promise.resolve();
    const request = new Request(input, init);
    if (request.url === SEED_URL) {
      return new Response(new Uint8Array([1, 2, 3]));
    }
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/folio-collab-rooms/join")) {
      server.joins += 1;
      server.joinedAt.push(server.elapsedMs);
      return server.joinStatus === 200
        ? Response.json({
            generation: server.generation,
            roomId: ROOM_NAME,
            roomName: ROOM_NAME,
            seedDownloadUrl: SEED_URL,
            shouldSeed: server.shouldSeed,
            snapshotRecovery: "none",
            token: `token-${server.joins}`,
            tokenExpiresAt: "2999-01-01T00:00:00.000Z",
          })
        : Response.json({}, { status: server.joinStatus });
    }
    if (pathname.endsWith("/snapshot/seed")) {
      server.receipts.push(await request.text());
      if (server.turnsAway.by === "receipt" && server.turnsAway.times > 0) {
        server.turnsAway.times -= 1;
        // The server hands a claimed seed out again only at a new generation.
        server.generation += 1;
        return Response.json({}, { status: 403 });
      }
      const answer = server.receiptAnswer;
      server.receiptAnswer = null;
      Object.assign(server, answer?.after);
      return Response.json({}, { status: answer?.status ?? 200 });
    }
    throw new TypeError(`Unexpected request: ${request.url}`);
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { useRef, useState } = await import("react");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { useFolioCollaborationRoom } =
  await import("./use-folio-collaboration-room");

const messages = await loadLocaleMessages("en");

afterEach(() => {
  restoreRealTimers();
  cleanup();
  RoomSocket.opened = [];
  server = newServer();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** The editor follows the room as soon as it is shown, as folio does. */
const SharedDocument = () => {
  const hasSessionChangesRef = useRef(false);
  const [enabled, setEnabled] = useState(true);
  const { state } = useFolioCollaborationRoom({
    hasSessionChangesRef,
    enabled,
    entityId: "entity-1",
    propertyId: "property-1",
    user: { id: "ada", image: null, name: "Ada" },
    workspaceId: "matter-1",
  });
  const collaboration = state.room?.collaboration;
  useExternalSyncEffect(() => {
    collaboration?.onEvent?.({ type: "synced", rev: 0 });
  }, [collaboration]);
  return (
    <>
      <p>{state.status}</p>
      <p>{state.status === "unavailable" ? state.message : null}</p>
      <button onClick={() => setEnabled(!enabled)} type="button">
        {messages.common.close}
      </button>
    </>
  );
};

const openDocument = async () => {
  const router = createRouter({
    routeTree: createRootRoute({ component: SharedDocument }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <RouterProvider router={router} />
    </IntlProvider>,
  );
};

test("a room joined again before its old socket closed connects once that closes", async () => {
  server.shouldSeed = true;
  server.receiptAnswer = { status: 409, after: { shouldSeed: false } };
  server.holdsClose = true;
  await openDocument();
  await waitFor(() => expect(server.joins).toBe(2));
  await screen.findByText("reconnecting");
  expect(RoomSocket.opened).toHaveLength(1);

  server.holdsClose = false;
  act(() => latestSocket().finishClose(1000));
  await screen.findByText("synced");
  expect(RoomSocket.opened).toHaveLength(2);
});

test.each([403, 404])(
  "a join refused with %i before the document was shown says so",
  async (status) => {
    server.authentication = "unanswered";
    await openDocument();
    await waitFor(() => expect(latestSocket().readyState).toBe(1));
    server.joinStatus = status;
    act(() =>
      latestSocket().finishClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE),
    );
    await waitFor(() => expect(server.joins).toBe(2));
    await screen.findByText("unavailable");
    screen.getByText(messages.folio.editPermissionDenied);
  },
);

test("a seed receipt refused for access takes edits again once access is back", async () => {
  server.shouldSeed = true;
  // The server hands a claimed seed out again only at a new generation.
  server.receiptAnswer = { status: 403, after: { generation: 2 } };
  await openDocument();
  await screen.findByText("synced");
  expect(server.joins).toBe(2);
  expect(server.receipts).toHaveLength(2);
});

test("a refusal stays shown until the server accepts a retry", async () => {
  server.authentication = "refused";
  await openDocument();
  await screen.findByText(messages.folio.editPermissionDenied);

  act(() => latestSocket().finishClose(1006));
  screen.getByText(messages.folio.editPermissionDenied);

  server.authentication = "accepted";
  await screen.findByText("synced");
});

test("a document synced before its grant is shown only as the grant allows", async () => {
  server.authentication = "unanswered";
  await openDocument();
  await waitFor(() => expect(latestSocket().readyState).toBe(1));
  act(() => latestSocket().replyWithContents());
  screen.getByText("connecting");

  act(() =>
    latestSocket().reply(
      MESSAGE.auth,
      AUTHENTICATED,
      ...wireString("readonly"),
    ),
  );
  screen.getByText("readOnly");
});

const CLOCK_STEP_MS = 100;
const CLOCK_STEPS = 200;

/** The digest lets pending replies arrive. */
const passClockStep = async () => {
  server.elapsedMs += CLOCK_STEP_MS;
  jest.advanceTimersByTime(CLOCK_STEP_MS);
  await sha256Hex(new Uint8Array(1));
};

const passTimeUntil = async (isReached: () => boolean) => {
  for (let step = 0; step < CLOCK_STEPS; step += 1) {
    if (isReached()) {
      return;
    }
    await act(passClockStep);
  }
  panic("The room never got there");
};

const openSyncedDocument = async () => {
  await openDocument();
  await screen.findByText("synced");
};

const expectJoinsToKeepApart = async (by: Server["turnsAway"]["by"]) => {
  jest.useFakeTimers();
  server.turnsAway = { by, times: 3 };
  act(() =>
    latestSocket().finishClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE),
  );
  await passTimeUntil(
    () => server.joins === 5 && screen.queryByText("synced") !== null,
  );
  const [, first = 0, second = 0, third = 0, fourth = 0] = server.joinedAt;
  expect(first).toBeLessThan(1000);
  expect(second - first).toBeGreaterThanOrEqual(1000);
  expect(third - second).toBeGreaterThanOrEqual(2000);
  expect(fourth - third).toBeGreaterThanOrEqual(4000);

  // That room synced and holds its seed, so the next rejoin does not wait.
  const closedAt = server.elapsedMs;
  act(() =>
    latestSocket().finishClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE),
  );
  await passTimeUntil(() => server.joins === 6);
  expect((server.joinedAt.at(-1) ?? 0) - closedAt).toBeLessThan(1000);
};

test("joins whose connection is closed again keep apart until one syncs", async () => {
  await openSyncedDocument();
  await expectJoinsToKeepApart("close");
});

test("joins whose connection is refused again keep apart until one syncs", async () => {
  await openSyncedDocument();
  await expectJoinsToKeepApart("refusal");
});

const expectOneRefusalToBeJoinedAtOnce = async () => {
  jest.useFakeTimers();
  server.turnsAway = { by: "refusal", times: 1 };
  act(() => latestSocket().finishClose(1006));
  await passTimeUntil(
    () => server.joins === 2 && screen.queryByText("synced") !== null,
  );
  // The provider took its own time to reconnect; the join adds none to it.
  expect(server.turnedAwayAt).toBeGreaterThan(0);
  expect((server.joinedAt.at(-1) ?? 0) - server.turnedAwayAt).toBeLessThan(
    1000,
  );
};

test("a connection whose token is no longer good is joined again at once", async () => {
  await openSyncedDocument();
  await expectOneRefusalToBeJoinedAtOnce();
});

test("joins whose seed receipt is refused keep apart across generations", async () => {
  await openSyncedDocument();
  server.shouldSeed = true;
  server.generation = 2;
  await expectJoinsToKeepApart("receipt");
  expect(server.generation).toBe(5);
});

const REPLY_ROUNDS = 50;

test("a join granted to a room that is left is not used when it is opened again", async () => {
  await openSyncedDocument();
  server.generation = 2;
  await act(async () => {
    latestSocket().finishClose(FOLIO_COLLAB_GENERATION_RETRY_CLOSE_CODE);
    // React renders once this ends, so the room is left before it connects.
    for (let round = 0; round < REPLY_ROUNDS; round += 1) {
      await sha256Hex(new Uint8Array(1));
    }
    screen.getByText(messages.common.close).click();
  });
  expect(server.joins).toBe(2);
  screen.getByText("unavailable");

  act(() => screen.getByText(messages.common.close).click());
  await screen.findByText("synced");
  expect(server.joins).toBe(3);
});
