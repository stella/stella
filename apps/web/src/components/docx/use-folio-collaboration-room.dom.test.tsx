import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { Awareness } from "y-protocols/awareness";
import type { Doc } from "yjs";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

const testState = createTestState({ file: import.meta.path, config: {} });
registerDomEnvironment({ url: "http://localhost:3000/editor" });
testState.setEnv("VITE_COLLAB_URL", "ws://localhost:3002");

/** The room's connection, in sync from the start. */
class SyncedProvider {
  readonly awareness: Awareness;
  readonly isSynced = true;
  readonly connect = async () => await Promise.resolve();
  readonly disconnect = () => undefined;
  readonly flushPendingUpdates = () => undefined;
  readonly sendStateless = () => undefined;
  constructor({ document }: { document: Doc }) {
    this.awareness = new Awareness(document);
  }
  destroy() {
    this.awareness.destroy();
  }
}
await mock.module("@hocuspocus/provider", () => ({
  HocuspocusProvider: SyncedProvider,
  WebSocketStatus: { Connecting: "connecting", Disconnected: "disconnected" },
}));

const SEED_URL = "https://files.example.test/seed.docx";
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    await Promise.resolve();
    const { url } = new Request(input, init);
    if (url === SEED_URL) {
      return new Response(new Uint8Array([1, 2, 3]));
    }
    if (new URL(url).pathname.endsWith("/folio-collab-rooms/join")) {
      return Response.json({
        generation: 1,
        roomId: "room-1",
        roomName: "room-1",
        seedDownloadUrl: SEED_URL,
        shouldSeed: false,
        snapshotRecovery: "none",
        token: "token",
        tokenExpiresAt: "2999-01-01T00:00:00.000Z",
      });
    }
    throw new TypeError(`Unexpected request: ${url}`);
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { useRef } = await import("react");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { IntlProvider } = await import("use-intl");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { OpenWorkQuestion } = await import("@/routes/-open-work-question");
const { useFolioCollaborationRoom } =
  await import("./use-folio-collaboration-room");

const messages = await loadLocaleMessages("en");

afterEach(() => cleanup());
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type RoomState = ReturnType<typeof useFolioCollaborationRoom>;

const openRoom = async () => {
  const seen: RoomState[] = [];
  const SharedDocument = () => {
    const hasSessionChangesRef = useRef(false);
    const state = useFolioCollaborationRoom({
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
    </IntlProvider>,
  );
  await screen.findByText("synced");
  // The effect that records the state may run after the text is on the page.
  const room = await waitFor(
    () => seen.at(-1)?.room ?? panic("The document is not in its room"),
  );
  return {
    /** What the editor tells the room is not confirmed yet. */
    report: (batches: number) =>
      room.collaboration.onEvent?.({ type: "pending", batches }),
  };
};

test("the last words of a shared document are confirmed before the session changes", async () => {
  const { report } = await openRoom();
  act(() => report(1));

  const change = mock(async () => await Promise.resolve("changed"));
  const outcome = settleBeforeSessionChange(change);
  await screen.findByText(messages.common.saving);
  expect(change).not.toHaveBeenCalled();
  expect(screen.queryByText(messages.common.unsavedLeaveConfirm)).toBeNull();

  act(() => report(0));
  expect(await outcome).toEqual({ type: "ran", result: "changed" });
  expect(screen.queryByText(messages.common.unsavedLeaveConfirm)).toBeNull();
  await waitFor(() =>
    expect(screen.queryByText(messages.common.saving) === null).toBe(true),
  );
});

test("a shared document with every edit confirmed holds nothing back", async () => {
  await openRoom();
  const change = mock(async () => await Promise.resolve("changed"));
  expect(await settleBeforeSessionChange(change)).toEqual({
    type: "ran",
    result: "changed",
  });
});
