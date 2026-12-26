import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });

device.session = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  clientId: "client-1",
  resource: "https://stella.example.test/v1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
// The person's event stream: it opens, then says nothing.
const firstOpen = Promise.withResolvers<undefined>();
const secondOpen = Promise.withResolvers<undefined>();
const opens = [firstOpen, secondOpen];
device.openEventStream = async () => {
  opens.shift()?.resolve(undefined);
  return await Promise.resolve(
    new Response(new ReadableStream({}), { status: 200 }),
  );
};
// Before the app's modules: the restored sign-in keeps the fetch it finds.
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) =>
    new URL(new Request(input).url).pathname === "/oauth2/token"
      ? Response.json({
          access_token: "access-1",
          expires_in: 3600,
          token_type: "Bearer",
        })
      : new Response(null, { status: 503 }),
  { preconnect: () => undefined },
);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider } = await import("@/connection/session-provider");
const { ActiveChatRunsProvider } =
  await import("@/components/active-chat-runs");
const { ChangesProvider, useChangeListener } =
  await import("@/components/changes");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

test("back in the foreground, open screens read what the closed stream missed", async () => {
  const heard: string[] = [];
  const Listener = () => {
    useChangeListener(["chatComments"], () => {
      heard.push("chatComments");
    });
    useChangeListener(["chatQueues"], () => {
      heard.push("chatQueues");
    });
    useChangeListener(["chats"], () => {
      heard.push("chats");
    });
    useChangeListener(["lawSuggestions"], () => {
      heard.push("lawSuggestions");
    });
    return null;
  };
  const root = createRoot(document.createElement("div"));
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <ChangesProvider>
          <ActiveChatRunsProvider>
            <Listener />
          </ActiveChatRunsProvider>
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  await act(async () => {
    await firstOpen.promise;
  });
  // The first open is this sign-in's first read of everything.
  expect(heard).toEqual([]);

  for (const state of ["background", "active"]) {
    await act(async () => {
      for (const listener of device.appStateListeners) {
        listener(state);
      }
    });
  }
  await act(async () => {
    await secondOpen.promise;
  });
  expect(heard.toSorted()).toEqual([
    "chatComments",
    "chatQueues",
    "chats",
    "lawSuggestions",
  ]);
});
