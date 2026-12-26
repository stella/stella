import { act, useState } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import { markNotificationRead } from "@/state/notifications";

import "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// React DOM reads the page once, when it loads: the page comes first.
const { createRoot } = await import("react-dom/client");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider, useChangeListener } =
  await import("@/components/changes");
const { useSettleNotificationRead } =
  await import("@/components/settle-notification-read");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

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

/** Marks one read, and counts how often the lists were told to read again. */
const Reader = () => {
  const settle = useSettleNotificationRead();
  const [reloads, setReloads] = useState(0);
  useChangeListener(["notifications"], () => {
    setReloads((count) => count + 1);
  });
  return (
    <button
      onClick={() => {
        void settle(
          source,
          markNotificationRead({ fetch, notificationId: "n1", source }),
        );
      }}
      type="button"
    >
      {reloads}
    </button>
  );
};

test.each([
  {
    outcome: "stored",
    answer: async () => Response.json({ unreadCount: 0 }),
  },
  {
    outcome: "refused",
    answer: async () => new Response(null, { status: 500 }),
  },
  {
    outcome: "never sent",
    answer: async () => await Promise.reject(new TypeError("offline")),
  },
])("a read that is $outcome has the list read again", async ({ answer }) => {
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(new URL(new Request(input, init).url).pathname);
      return await answer();
    },
    { preconnect: originalFetch.preconnect },
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SessionProvider>
        <ChangesProvider>
          <Reader />
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  const button = container.querySelector("button");
  expect(button?.textContent).toBe("0");
  await act(async () => {
    button?.click();
  });
  expect(asked).toEqual(["/v1/notifications/n1/read"]);
  expect(button?.textContent).toBe("1");
  await act(async () => root.unmount());
});
