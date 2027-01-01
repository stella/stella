import { act, type Ref, useImperativeHandle } from "react";

import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

import { STORAGE_FULL_CODE } from "@stll/api-contract/request-delivery";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import { ExpoFormData } from "@/connection/test-support/expo-form-data";
import messages from "@/i18n/langs/en.json";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type AlertButton = { text: string; onPress?: () => void };

/** What the person was told, with the buttons under it. */
const alerts: {
  message: string;
  detail: string | undefined;
  buttons: AlertButton[];
}[] = [];
void mock.module("react-native", () => ({
  Alert: {
    alert: (message: string, detail?: string, buttons: AlertButton[] = []) => {
      alerts.push({ message, detail, buttons });
    },
  },
  AppState: {
    addEventListener: () => ({ remove: () => undefined }),
    currentState: "active",
  },
  Platform: { OS: "ios" },
}));

type Leave = (event: { repeat: () => void }) => void;
/** Going back from the document, while something holds the screen. */
let leave: Leave | null = null;
void mock.module("expo-router/react-navigation", () => ({
  usePreventRemove: (held: boolean, callback: Leave) => {
    leave = held ? callback : null;
  },
}));

// React DOM reads the page once, when it loads: the page comes first.
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { useDocumentEditing } =
  await import("@/components/use-document-editing");

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
const store = createSessionStore({
  read: async () => SESSION,
  write: async () => {},
  prepareClear: async () => {},
  clear: async () => {},
});
const source = createAccessTokenSource({
  fetch: async () => await Promise.reject(new TypeError("unused")),
  initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
  now: () => 0,
  session: SESSION,
  generation: store.generation(),
  store,
});
const TARGET = {
  workspaceId: "matter-1",
  entityId: "entity-1",
  propertyId: "property-1",
};

const originalFetch = globalThis.fetch;
const originalFormData = globalThis.FormData;
let unmount: () => Promise<void> = async () => undefined;
beforeEach(() => {
  alerts.length = 0;
  globalThis.FormData = ExpoFormData;
});
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
  globalThis.fetch = originalFetch;
  globalThis.FormData = originalFormData;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ended = () =>
  Response.json(
    {
      code: "desktop_edit_session_ended",
      message: "Desktop edit session not found.",
    },
    { status: 404 },
  );

const storageFull = () =>
  Response.json({ code: STORAGE_FULL_CODE, message: "Full." }, { status: 413 });

type Editing = ReturnType<typeof useDocumentEditing>;

const Screen = ({ ref }: { ref: Ref<Editing> }) => {
  const editing = useDocumentEditing({
    source,
    target: TARGET,
    viewedVersion: 2,
    onFinished: () => panic("Nothing was published"),
  });
  useImperativeHandle(ref, () => editing);
  return null;
};

/** The screen of a document, once its edit was asked for and answered. */
const requestEditing = async () => {
  const screen: { current: Editing | null } = { current: null };
  const root = createRoot(document.createElement("div"));
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Screen ref={screen} />
      </IntlProvider>,
    );
  });
  const editing = () => screen.current ?? panic("The screen did not render");
  await act(async () => {
    editing().requestEdit();
  });
  return editing;
};

/**
 * A document being edited on the phone, until the server ends the edit.
 * `answer` replies to a save or a finish.
 */
const openEditing = async (answer: (action: string) => Response = ended) => {
  const sent: string[] = [];
  let hasEnded = false;
  let stream: ReadableStreamDefaultController<Uint8Array> | null = null;
  const refusedStream = Promise.withResolvers<undefined>();
  device.openEventStream = async () => {
    if (hasEnded) {
      refusedStream.resolve(undefined);
      return ended();
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          stream = controller;
        },
      }),
    );
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      const action = pathname.split("/").at(-1) ?? panic("A bare address");
      sent.push(action);
      return action === "open"
        ? Response.json({
            baseVersionNumber: 2,
            downloadUrl: "https://storage.example.com/working-copy",
            fileName: "Smlouva.docx",
            newerVersionNumber: null,
            resumedFromCheckpoint: false,
            sessionId: "session-1",
            sessionToken: "t".repeat(64),
          })
        : answer(action);
    },
    { preconnect: () => undefined },
  );

  const editing = await requestEditing();
  expect(editing().canEdit).toBe(true);
  return {
    editing,
    sent,
    /** Ends the edit; `connection` is what the server does with the stream. */
    end: async (connection: "closed" | "open") => {
      hasEnded = true;
      if (connection === "closed") {
        await act(async () => {
          stream?.close();
          await refusedStream.promise;
        });
      }
    },
    /** The viewer hands over what was typed: after a pause, or for Done. */
    save: async (final = false) => {
      let isStored = true;
      await act(async () => {
        editing().writeEdit(0, btoa("PK typed"));
        isStored = await editing().editSaved(
          { type: "snapshot", size: 8 },
          final,
          1,
        );
      });
      return isStored;
    },
  };
};

const { leaseLost, leave: leaveLabel, stay } = messages.document.edit;

test.each([
  { moment: "before", connection: "closed", uploads: [] },
  { moment: "with", connection: "open", uploads: ["checkpoint"] },
] as const)(
  "text typed in an edit the server ended stays on screen, told of $moment its first save",
  async ({ connection, uploads }) => {
    const { editing, end, save, sent } = await openEditing();
    const { revision } = editing();
    act(() => editing().editDirty(1));
    await end(connection);
    // The viewer keeps text whose save was refused, and hands it over again.
    expect(await save()).toBe(false);

    expect(alerts.map(({ message }) => message)).toEqual([leaseLost]);
    expect(editing()).toMatchObject({
      canEdit: false,
      phase: { status: "editing", file: null },
      // A new revision would reload the viewer without the typed text.
      revision,
      saveState: "notSaved",
    });

    const repeat = mock(() => undefined);
    const goBack = () =>
      act(() => (leave ?? panic("The screen let go"))({ repeat }));
    const press = (label: string) =>
      act(() => {
        const button = alerts
          .at(-1)
          ?.buttons.find(({ text }) => text === label);
        (button ?? panic(`No ${label} to press`)).onPress?.();
      });
    goBack();
    expect(alerts.at(-1)?.message).toBe(leaseLost);
    press(stay);
    expect(repeat).not.toHaveBeenCalled();
    expect(editing()).toMatchObject({
      phase: { status: "editing" },
      revision,
      saveState: "notSaved",
    });
    goBack();
    press(leaveLabel);
    expect(repeat).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(["open", ...uploads]);
  },
);

const edit = messages.document.edit;

/** Done, or going back: the viewer hands over the rest, and is told. */
const finishWith = async (
  { editing, save }: Awaited<ReturnType<typeof openEditing>>,
  begin: () => void,
) => {
  act(begin);
  expect(editing().phase.status).toBe("finishing");
  const isStored = await save(true);
  const { message, buttons } = alerts.at(-1) ?? panic("Nothing was said");
  return { isStored, message, buttons: buttons.map(({ text }) => text) };
};

test("text that finds the storage full stays on screen, and the person is told why until it is stored", async () => {
  let isFull = true;
  const opened = await openEditing((action) => {
    if (action !== "checkpoint") {
      return panic(`Text that is not stored was finished: ${action}`);
    }
    return isFull ? storageFull() : Response.json({});
  });
  const { editing, save } = opened;
  const { revision } = editing();
  act(() => editing().editDirty(1));
  expect(editing().saveState).toBe("notSaved");
  // A save after a pause interrupts nobody: the header says it.
  expect(await save()).toBe(false);
  expect(alerts).toEqual([]);
  expect(editing().saveState).toBe("notSavedStorageFull");
  act(() => editing().editDirty(1));
  expect(editing().saveState).toBe("notSavedStorageFull");

  expect(await finishWith(opened, () => editing().requestFinish())).toEqual({
    isStored: false,
    message: edit.storageFull,
    buttons: [edit.stay],
  });
  const goBack = () =>
    (leave ?? panic("The screen let go"))({ repeat: () => undefined });
  expect(await finishWith(opened, goBack)).toEqual({
    isStored: false,
    message: edit.storageFull,
    buttons: [edit.stay, edit.leave],
  });
  expect(editing()).toMatchObject({
    canEdit: true,
    phase: { status: "editing" },
    revision,
    saveState: "notSavedStorageFull",
  });

  isFull = false;
  expect(await save()).toBe(true);
  expect(editing().saveState).toBe("saved");
});

test("a version that finds the storage full leaves a stored draft that can be edited on", async () => {
  const opened = await openEditing((action) =>
    action === "checkpoint" ? Response.json({}) : storageFull(),
  );
  const { editing, save, sent } = opened;
  act(() => editing().editDirty(1));
  expect(await finishWith(opened, () => editing().requestFinish())).toEqual({
    isStored: true,
    message: edit.storageFullVersion,
    buttons: [edit.stay],
  });
  expect(editing()).toMatchObject({
    canEdit: true,
    phase: { status: "editing" },
    saveState: "saved",
  });
  // The edit is still open: newer text is stored in it.
  act(() => editing().editDirty(1));
  expect(await save()).toBe(true);
  expect(sent).toEqual(["open", "checkpoint", "finalize", "checkpoint"]);
});

const readOnly = (status: number) =>
  Response.json(
    { code: "entity_read_only", message: "Read-only." },
    { status },
  );

test("a document that opens for reading only is said to be so, and stays in view", async () => {
  globalThis.fetch = Object.assign(async () => readOnly(422), {
    preconnect: () => undefined,
  });
  const editing = await requestEditing();
  expect(alerts.map(({ message }) => message)).toEqual([edit.readOnly]);
  expect(editing()).toMatchObject({
    canEdit: false,
    phase: { status: "viewing" },
  });
});

test("an edit whose document opens for reading only ends with Done", async () => {
  const opened = await openEditing((action) =>
    action === "checkpoint" ? Response.json({}) : readOnly(409),
  );
  const { editing, sent } = opened;
  const { revision } = editing();
  act(() => editing().editDirty(1));
  expect(await finishWith(opened, () => editing().requestFinish())).toEqual({
    isStored: true,
    message: edit.readOnly,
    buttons: [],
  });
  // The phone lists no drafts, so the message names the place that does.
  expect(alerts.at(-1)?.detail).toBe(
    "Your changes are kept as a draft. You can download them on the web for 30 days, under Saved drafts in this matter.",
  );
  expect(editing()).toMatchObject({
    canEdit: false,
    phase: { status: "viewing" },
    // The viewer loads the document again.
    revision: revision + 1,
  });
  expect(sent).toEqual(["open", "checkpoint", "finalize"]);
});
