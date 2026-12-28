import { act, Suspense, use } from "react";

import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { ChangesProvider, useChanged } from "@/components/changes";
import { useTaskMuteState } from "@/components/task-mute-state";
import type { MuteStateLoad } from "@/components/task-mute-state";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// React DOM reads the page once, when it loads: the page comes first.
const { createRoot } = await import("react-dom/client");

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

const Task = () => {
  const { load } = useTaskMuteState({
    matterId: "w1",
    source,
    taskId: "t1",
  });
  return (
    <Suspense>
      <MuteState load={load} />
    </Suspense>
  );
};

const MuteState = ({ load }: { load: MuteStateLoad }) => {
  const loaded = use(load);
  return Result.isOk(loaded) ? loaded.value : "not read";
};

/** What the event stream and the notifications list do on a change. */
const Elsewhere = () => {
  const changed = useChanged();
  return (
    <button onClick={() => changed("notifications")} type="button">
      changed
    </button>
  );
};

test("a mute changed on another device, or in the notifications list, shows on the open task", async () => {
  let muteState = "unmuted";
  const asked: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(new URL(new Request(input, init).url).pathname);
      return Response.json({ muteState });
    },
    { preconnect: originalFetch.preconnect },
  );
  const task = document.createElement("div");
  const root = createRoot(task);
  await act(async () => {
    root.render(
      <ChangesProvider>
        <p>
          <Task />
        </p>
        <Elsewhere />
      </ChangesProvider>,
    );
  });
  const shown = () => task.querySelector("p")?.textContent;
  expect(shown()).toBe("unmuted");

  muteState = "muted";
  await act(async () => {
    task.querySelector("button")?.click();
  });
  expect(shown()).toBe("muted");
  expect(asked).toEqual([
    "/v1/tasks/w1/t1/mute-state",
    "/v1/tasks/w1/t1/mute-state",
  ]);
  await act(async () => root.unmount());
});
