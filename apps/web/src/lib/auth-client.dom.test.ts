import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });

const { authClient, listAuthSessions, OAUTH_RESTART_SETTLE_MS } =
  await import("@/lib/auth-client");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { getOauthHashFragment } = await import("@/lib/oauth-provider");

const originalFetch = globalThis.fetch;
let originConsentId: string | null | undefined;
let handoffRequests = 0;
let handoffResponse: Response | "network-error" = Response.json({
  sessions: [{ id: "session-one", clientName: "Connected app" }],
});
let sessionResponse: Response | undefined;

globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/list-sessions")) {
      if (sessionResponse) {
        return sessionResponse;
      }
      return Response.json([
        {
          id: "session-one",
          originConsentId,
          userId: "user-one",
          token: "ordinary-session-token",
          expiresAt: "2026-10-14T00:00:00.000Z",
          createdAt: "2026-10-13T00:00:00.000Z",
          updatedAt: "2026-10-13T00:00:00.000Z",
          ipAddress: null,
          userAgent: "Browser",
        },
      ]);
    }
    if (url.pathname.endsWith("/mcp-handoff/sessions")) {
      handoffRequests += 1;
      if (handoffResponse === "network-error") {
        throw new TypeError("Network unavailable");
      }
      return handoffResponse;
    }
    if (url.pathname.endsWith("/sign-in/social")) {
      return Response.json({ error: "invalid_signature" }, { status: 400 });
    }
    return Response.json({ message: "Unexpected request" }, { status: 404 });
  },
  { preconnect: () => undefined },
);

beforeEach(() => {
  originConsentId = undefined;
  handoffRequests = 0;
  sessionResponse = undefined;
  handoffResponse = Response.json({
    sessions: [{ id: "session-one", clientName: "Connected app" }],
  });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

describe("auth session listing", () => {
  test("returns a session-list error without requesting handoff labels", async () => {
    sessionResponse = Response.json(
      { message: "Unavailable" },
      { status: 503 },
    );

    const result = await listAuthSessions();

    expect(result.error).not.toBeNull();
    expect(handoffRequests).toBe(0);
  });

  test.each([
    [
      "HTTP failure",
      Response.json({ message: "Unavailable" }, { status: 503 }),
    ],
    ["network failure", "network-error"],
    ["invalid response", Response.json({ sessions: [{ id: 42 }] })],
  ] as const)(
    "keeps ordinary sessions when handoff lookup has %s",
    async (_, response) => {
      originConsentId = "consent-one";
      handoffResponse = response;

      const result = await listAuthSessions();

      expect(handoffRequests).toBe(1);
      expect(result.error).toBeNull();
      expect(result.data).toHaveLength(1);
      expect(result.data?.[0]).toMatchObject({
        id: "session-one",
        userId: "user-one",
      });
      expect(result.data?.[0]?.originClientName).toBeNull();
      expect(handoffRequests).toBe(1);
    },
  );

  test("does not request handoff labels for ordinary sessions", async () => {
    const result = await listAuthSessions();

    expect(result.error).toBeNull();
    expect(result.data).toHaveLength(1);
    expect(result.data?.[0]?.originClientName).toBeNull();
    expect(handoffRequests).toBe(0);

    originConsentId = null;
    const nullProvenance = await listAuthSessions();

    expect(nullProvenance.error).toBeNull();
    expect(nullProvenance.data?.[0]?.originClientName).toBeNull();
    expect(handoffRequests).toBe(0);

    originConsentId = "";
    const emptyProvenance = await listAuthSessions();

    expect(emptyProvenance.error).toBeNull();
    expect(emptyProvenance.data?.[0]?.originClientName).toBeNull();
    expect(handoffRequests).toBe(0);
  });

  test("labels a session when the optional handoff lookup succeeds", async () => {
    originConsentId = "consent-one";
    const result = await listAuthSessions();

    expect(result.error).toBeNull();
    expect(result.data?.[0]?.originClientName).toBe("Connected app");
    expect(handoffRequests).toBe(1);
  });
});

/** Lets every answer that is already on its way reach the caller. */
const settleMicrotasks = async () => {
  for (let turn = 0; turn < 50; turn += 1) {
    await Promise.resolve();
  }
};

describe("a refused signed OAuth request", () => {
  const signIn = async () =>
    await authClient.signIn.social({ provider: "google" });

  beforeEach(() => {
    jest.useFakeTimers();
    window.location.hash = getOauthHashFragment("client_id=client-1&sig=abc");
  });

  afterEach(() => {
    restoreRealTimers();
    browserStorage("session")?.clear();
    window.location.hash = "";
  });

  test("reaches the caller when the browser keeps the page", async () => {
    const replaced = Promise.withResolvers<undefined>();
    const replace = spyOn(window.location, "replace").mockImplementation(() =>
      replaced.resolve(undefined),
    );
    try {
      let settled = false;
      const call = signIn().finally(() => {
        settled = true;
      });
      await replaced.promise;
      jest.advanceTimersByTime(OAUTH_RESTART_SETTLE_MS - 1);
      await settleMicrotasks();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
      expect((await call).error?.status).toBe(400);
      expect(replace).toHaveBeenCalledTimes(1);
    } finally {
      replace.mockRestore();
    }
  });

  test("restarts once and leaves the call pending", async () => {
    const replaced = Promise.withResolvers<string>();
    const replace = spyOn(window.location, "replace").mockImplementation(
      (href) => replaced.resolve(String(href)),
    );
    try {
      let settled = false;
      const first = signIn().finally(() => {
        settled = true;
      });
      const outcome = await Promise.race([replaced.promise, first]);
      expect(outcome).toContain("/oauth2/authorize?client_id=client-1");

      // A refusal right after the restart is the caller's to show.
      const second = await signIn();
      expect(second.error?.status).toBe(400);
      expect(replace).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
    } finally {
      replace.mockRestore();
    }
  });
});
