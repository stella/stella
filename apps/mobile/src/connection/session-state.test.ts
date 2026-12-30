import { expect, test } from "bun:test";

import { createAccessTokenSource, createSessionStore } from "./session";
import type { StoredSession } from "./session";
import { createSessionStateStore } from "./session-state";

const SESSION = {
  clientId: "client",
  issuer: "http://localhost:3400",
  refreshToken: "refresh",
  resource: "http://localhost:3400",
  serverUrl: "http://localhost:3400",
  signInId: "sign-in",
  tokenEndpoint: "http://localhost:3400/token",
  userId: "user",
} satisfies StoredSession;

const source = () => {
  const store = createSessionStore({
    clear: async () => undefined,
    prepareClear: async () => undefined,
    read: async () => undefined,
    write: async () => undefined,
  });
  return createAccessTokenSource({
    fetch,
    generation: store.generation(),
    initialAccess: undefined,
    now: () => 0,
    session: SESSION,
    store,
  });
};

test("a screen made again after a sign-in finds the person signed in", () => {
  const store = createSessionStateStore(undefined);
  expect(store.read()).toEqual({ status: "signed-out", ended: false });
  const signedIn = { status: "signed-in", source: source() } as const;
  const first: unknown[] = [];
  const leave = store.subscribe(() => {
    first.push(store.read());
  });
  store.setState(() => signedIn);
  leave();
  // The second screen of the same process.
  expect(first).toEqual([signedIn]);
  expect(store.read()).toBe(signedIn);
});

test("a screen made again after a sign-out does not bring the session back", () => {
  const store = createSessionStateStore(source());
  expect(store.read().status).toBe("signed-in");
  store.setState(() => ({ status: "signed-out", ended: true }));
  expect(store.read()).toEqual({ status: "signed-out", ended: true });
});

test("an update that changes nothing wakes no screen", () => {
  const store = createSessionStateStore(undefined);
  let woken = 0;
  store.subscribe(() => {
    woken += 1;
  });
  store.setState((current) => current);
  expect(woken).toBe(0);
});
