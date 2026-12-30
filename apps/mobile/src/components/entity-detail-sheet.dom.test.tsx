import { useLayoutEffect, useReducer, useTransition } from "react";

import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });

const session = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  revocationEndpoint: "https://stella.example.test/oauth2/revoke",
  resource: "https://stella.example.test/v1",
  clientId: "client-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
device.session = session;

/** The route the sheet is on: options set by its content render it again. */
let renderRoute = () => {};

/** What the navigator does as a screen first sets options while it is open. */
const ScreenOptions = () => {
  useLayoutEffect(() => {
    renderRoute();
  }, []);
  return null;
};

void mock.module("expo-router", () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
  Stack: { Screen: ScreenOptions },
  useGlobalSearchParams: () => ({}),
  useRouter: () => ({}),
  useSegments: () => [],
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Stack } = await import("expo-router");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider } = await import("@/components/changes");
const { RoleProvider } = await import("@/components/role");
const { SelectionProvider } = await import("@/components/selection");
const { EntityDetailSheet } = await import("@/components/entity-detail-sheet");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const testSource = () => {
  const store = createSessionStore({
    read: async () => session,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () => new Response(null, { status: 500 }),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session,
    store,
    generation: store.generation(),
  });
};

const previousFetch = globalThis.fetch;
let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
  renderRoute = () => {};
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const NAME = "Send the revised clause";
const TASK = {
  assignees: [],
  children: [],
  createdAt: "2026-10-01T08:00:00.000Z",
  id: "t1",
  linksAsSource: [],
  linksAsTarget: [],
  name: NAME,
  priority: null,
  status: "open",
  updatedAt: "2026-10-01T08:00:00.000Z",
};

const ANSWERS: Record<string, unknown> = {
  "/v1/entities/m1/entity/t1": { entityId: "t1", kind: "task", name: NAME },
  "/v1/tasks/m1/people": { people: [] },
  "/v1/tasks/m1/t1": TASK,
  "/v1/tasks/m1/t1/comments": { items: [], nextCursor: null },
  "/v1/tasks/m1/t1/mute-state": { muteState: "unmuted" },
  "/v1/workspaces/m1": {
    id: "m1",
    name: "Harbour lease",
    reference: "2026/001",
    stampedVersionCount: 0,
    status: "active",
  },
};

/** The task's route, once it shows `settled`. */
const openTask = async (
  settled: string,
  answers: Record<string, unknown> = ANSWERS,
) => {
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
      );
      asked.push(pathname);
      // Each answer in its own turn, as from a server.
      await setImmediate();
      const answer = answers[pathname];
      return answer === undefined
        ? Response.json({ message: "no" }, { status: 500 })
        : Response.json(answer);
    },
    { preconnect: () => undefined },
  );
  const source = testSource();
  const closed: string[] = [];
  const Route = () => {
    const [, render] = useReducer((count: number) => count + 1, 0);
    useLayoutEffect(() => {
      renderRoute = render;
    }, []);
    const transition = useTransition();
    return (
      <EntityDetailSheet
        entityId="t1"
        // New options on every render, as a screen with a close button has.
        fallbackHeader={<Stack.Screen options={{ title: "" }} />}
        onDeleted={() => closed.push("closed")}
        source={source}
        transition={transition}
        workspaceId="m1"
      />
    );
  };
  const container = document.createElement("div");
  const shown = new Promise<void>((resolve) => {
    new MutationObserver((_changes, observer) => {
      if (container.textContent.includes(settled)) {
        observer.disconnect();
        resolve();
      }
    }).observe(container, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  // Outside `act`, which reveals at once: React holds a reveal back for a
  // moment after the last one, and an answer landing then starts it over.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  root.render(
    <SessionProvider>
      <RoleProvider>
        <SelectionProvider>
          <ChangesProvider>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <Route />
            </IntlProvider>
          </ChangesProvider>
        </SelectionProvider>
      </RoleProvider>
    </SessionProvider>,
  );
  await shown;
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  return { asked, closed, container };
};

test("a task opens with each of its reads made once", async () => {
  const { asked } = await openTask(messages.tasks.comments.comment);
  expect(asked.toSorted()).toEqual(Object.keys(ANSWERS).toSorted());
});
