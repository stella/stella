import { QueryClient } from "@tanstack/react-query";
import { afterAll, afterEach, describe, expect } from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";
import { requestTest as test } from "@stll/start-runtime/test-request";
import { waitFor } from "@stll/test-kit";

import {
  SESSION_CHANGE,
  UNKNOWN_SESSION_CHANGE,
} from "@/lib/account/session-signal";
import type { HeardSessionChange } from "@/lib/account/session-signal";
import { organizationListKey } from "@/lib/resource-query-roots.logic";

// The session the server reports; changed by "another tab".
let signedIn: string | null = "user-a";
let sessionReads = 0;
/** How the session read fails, when it does. */
let sessionFailure: (() => Response) | null = null;
let professionalUseAccepted = false;

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    await Promise.resolve();
    if (url.pathname.endsWith("/api/auth/get-session")) {
      sessionReads += 1;
      if (sessionFailure !== null) {
        return sessionFailure();
      }
      const member = signedIn;
      return Response.json(
        member === null
          ? null
          : {
              session: {
                id: "current",
                userId: member,
                activeOrganizationId: "org-x",
              },
              user: { id: member, email: "member@example.test", name: "" },
            },
      );
    }
    if (url.pathname.endsWith("/me/professional-use")) {
      if (init?.method === "POST") {
        professionalUseAccepted = true;
      }
      return Response.json(
        professionalUseAccepted
          ? {
              status: "accepted",
              statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
              termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
              acceptedAt: "2026-10-10T07:00:00.000Z",
            }
          : { status: "required" },
      );
    }
    return Response.json(null, { status: 404 });
  },
  { preconnect: () => undefined },
);

const { professionalUseOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { api } = await import("@/lib/api");
const { unwrapApiResponse } = await import("@/lib/errors/api");
const { installSessionChangeListener } =
  await import("@/lib/account/session-change-listener");
const { installSessionCacheGuard } = await import("@/lib/session-cache-guard");
const { installUserScopedStorage } =
  await import("@/lib/account/install-user-scoped-storage");

afterEach(() => {
  sessionFailure = null;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

/** A second tab: its cache, its view state and the reloads it asks for. */
const createTab = async () => {
  const queryClient = new QueryClient();
  await queryClient.query(sessionOptions);
  let hidden = false;
  let signal: (change: HeardSessionChange) => void = () => undefined;
  let restored: () => void = () => undefined;
  let visible: () => void = () => undefined;
  const reloads: number[] = [];
  installSessionChangeListener(queryClient, {
    endPage: () => undefined,
    listen: (onSignal) => {
      signal = onSignal;
      return () => undefined;
    },
    onRestore: (listener) => {
      restored = listener;
      return () => undefined;
    },
    isHidden: () => hidden,
    onVisible: (listener) => {
      visible = listener;
      return () => undefined;
    },
    reloadDocument: () => {
      reloads.push(reloads.length);
    },
  });
  return {
    queryClient,
    reloads,
    receive: (change: HeardSessionChange = SESSION_CHANGE.updated) => {
      signal(change);
    },
    restore: () => {
      restored();
    },
    hide: () => {
      hidden = true;
    },
    show: () => {
      hidden = false;
      visible();
    },
  };
};

const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await nextMacrotask();
  }
};

describe("a tab told that the session changed elsewhere", () => {
  test("resets once when its user signed out, however many notes arrive", async () => {
    signedIn = "user-a";
    const tab = await createTab();

    signedIn = null;
    tab.receive(SESSION_CHANGE.signedOut);
    tab.receive(SESSION_CHANGE.signedOut);
    await settle();

    expect(tab.reloads).toHaveLength(1);
  });

  test("resets when its user signed out after their session was read as ended", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    signedIn = null;
    tab.receive();
    await settle();
    expect(tab.queryClient.getQueryData(sessionOptions.queryKey)).toBeNull();

    tab.receive(SESSION_CHANGE.signedOut);
    await settle();

    expect(tab.reloads).toHaveLength(1);
  });

  test("stays where it is when the session it reads has ended", async () => {
    signedIn = "user-a";
    const tab = await createTab();

    signedIn = null;
    tab.receive();
    await settle();

    expect(tab.reloads).toEqual([]);
  });

  test("resets after a note it cannot read when nobody is signed in any more", async () => {
    signedIn = "user-a";
    const tab = await createTab();

    signedIn = null;
    tab.receive(UNKNOWN_SESSION_CHANGE);
    await settle();

    expect(tab.reloads).toHaveLength(1);
  });

  test("reads its session again after a note it cannot read and stays with its member", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    const readsBefore = sessionReads;

    tab.receive(UNKNOWN_SESSION_CHANGE);
    await settle();

    expect(sessionReads).toBe(readsBefore + 1);
    expect(tab.reloads).toEqual([]);
  });

  test("reads its session again past the usual freshness window", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    const readsBefore = sessionReads;

    tab.receive();
    await settle();

    expect(sessionReads).toBe(readsBefore + 1);
  });

  test("a tab with cached required reads accepted after another tab accepts", async () => {
    signedIn = "user-a";
    professionalUseAccepted = false;
    const tabA = await createTab();
    const tabB = await createTab();
    const options = professionalUseOptions("user-a");
    await tabA.queryClient.query(options);
    expect(tabA.queryClient.getQueryData(options.queryKey)?.status).toBe(
      "required",
    );
    expect(
      tabA.queryClient
        .getQueryCache()
        .find({ queryKey: options.queryKey })
        ?.getObserversCount(),
    ).toBe(0);

    unwrapApiResponse(
      await api.me["professional-use"].post({
        statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
      }),
    );
    const accepted = await tabB.queryClient.query(options);
    expect(accepted.status).toBe("accepted");
    // The existing session broadcast delivers the acceptance note to tab A.
    tabA.receive();
    await settle();

    expect(tabA.queryClient.getQueryData(options.queryKey)?.status).toBe(
      "accepted",
    );
    expect((await tabA.queryClient.query(options)).status).toBe("accepted");
    expect(tabA.reloads).toEqual([]);
    tabA.queryClient.clear();
    tabB.queryClient.clear();
  });

  test("another sign-in by the same member drops the previous organization choices", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    const client = tab.queryClient;
    client.setQueryData(
      sessionOptions.queryKey,
      (previous) =>
        previous && {
          ...previous,
          session: { ...previous.session, id: "prior" },
        },
    );
    const key = organizationListKey("user-a");
    client.setQueryData(key, ["org-x", "org-y"]);
    const stop = installSessionCacheGuard(client, {
      isAuthFlowPage: () => false,
      reloadDocument: () => {
        tab.reloads.push(1);
      },
      reloadDocumentAt: () => {
        tab.reloads.push(1);
      },
    });
    tab.receive(SESSION_CHANGE.updated);
    await settle();
    expect(client.getQueryData(key)).toBeUndefined();
    expect(tab.reloads).toEqual([]);
    stop();
  });

  test("the same user still signed in changes nothing", async () => {
    signedIn = "user-a";
    const tab = await createTab();

    tab.receive();
    await settle();

    expect(tab.reloads).toEqual([]);
  });

  test("a different user signed in elsewhere resets the tab once, through the session cache guard", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    const guardReloads: string[] = [];
    installSessionCacheGuard(tab.queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => {
        guardReloads.push("reload");
      },
      reloadDocumentAt: (href) => {
        guardReloads.push(href);
      },
    });
    // The guard learns whose cache this is from a session read.
    await tab.queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });

    signedIn = "user-b";
    tab.receive();
    await settle();

    expect(guardReloads).toEqual(["reload"]);
    expect(tab.reloads).toEqual([]);
  });

  test("a tab out of view lets go of the user at once, without a read, and reloads when it is back", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    installSessionCacheGuard(tab.queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => undefined,
      reloadDocumentAt: () => undefined,
    });
    tab.queryClient.setQueryData(["matters"], ["Matter of user-a"]);
    tab.hide();
    const readsBefore = sessionReads;

    signedIn = null;
    tab.receive(SESSION_CHANGE.signedOut);
    await settle();
    expect(sessionReads).toBe(readsBefore);
    expect(tab.queryClient.getQueryData(sessionOptions.queryKey)).toBeNull();
    expect(tab.queryClient.getQueryData(["matters"])).toBeUndefined();
    expect(tab.reloads).toEqual([]);

    tab.show();
    await settle();
    expect(tab.reloads).toHaveLength(1);
  });

  test("a tab out of view drops its user's cached entries at once, keeping their history for them", async () => {
    signedIn = "user-a";
    const tab = await createTab();
    const local = new Map<string, string>();
    const area = {
      get length() {
        return local.size;
      },
      clear: () => {
        local.clear();
      },
      getItem: (key: string) => local.get(key) ?? null,
      key: (index: number) => [...local.keys()][index] ?? null,
      removeItem: (key: string) => {
        local.delete(key);
      },
      setItem: (key: string, value: string) => {
        local.set(key, value);
      },
    };
    installUserScopedStorage(tab.queryClient, () => ({
      local: area,
      session: null,
    }));
    await tab.queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    area.setItem("law_search_history:u:user-a", "[]");
    area.setItem("stella.report-exports.active:u:user-a", "{}");
    tab.hide();

    signedIn = null;
    tab.receive(SESSION_CHANGE.signedOut);
    await settle();

    expect([...local.keys()]).toEqual(["law_search_history:u:user-a"]);
    expect(tab.reloads).toEqual([]);
  });

  const FAILURES: [failure: string, fail: () => Response][] = [
    ["a server error", () => Response.json(null, { status: 500 })],
    [
      "no connection",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    [
      "no answer in time",
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ],
  ];
  type Tab = Awaited<ReturnType<typeof createTab>>;
  const REASONS_TO_READ: [reason: string, give: (tab: Tab) => void][] = [
    [
      "a note it cannot read",
      (tab) => {
        tab.receive(UNKNOWN_SESSION_CHANGE);
      },
    ],
    [
      "a restore",
      (tab) => {
        tab.restore();
      },
    ],
  ];

  const keepsMemberAndPage = async (
    give: (tab: Tab) => void,
    fail: () => Response,
  ) => {
    signedIn = "user-a";
    const tab = await createTab();
    installSessionCacheGuard(tab.queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => {
        tab.reloads.push(tab.reloads.length);
      },
      reloadDocumentAt: () => {
        tab.reloads.push(tab.reloads.length);
      },
    });
    const session = tab.queryClient.getQueryData(sessionOptions.queryKey);
    expect(session?.user.id).toBe("user-a");
    tab.queryClient.setQueryData(["matters"], ["Matter of user-a"]);
    const readsBefore = sessionReads;

    sessionFailure = fail;
    give(tab);
    await waitFor(
      () => {
        const read = tab.queryClient.getQueryState(sessionOptions.queryKey);
        return read?.status === "error" && read.fetchStatus === "idle";
      },
      { description: "the session read to fail" },
    );
    await settle();

    expect(sessionReads).toBeGreaterThan(readsBefore);
    expect(tab.reloads).toEqual([]);
    expect(tab.queryClient.getQueryData(sessionOptions.queryKey)).toEqual(
      session,
    );
    expect(tab.queryClient.getQueryData(["matters"])).toEqual([
      "Matter of user-a",
    ]);
  };

  for (const [reason, give] of REASONS_TO_READ) {
    for (const [failure, fail] of FAILURES) {
      test(`keeps its member and its page when the read after ${reason} meets ${failure}`, async () => {
        await keepsMemberAndPage(give, fail);
      });
    }
  }

  test("a page restored from the back/forward cache reads its session again", async () => {
    signedIn = "user-a";
    const tab = await createTab();

    signedIn = null;
    tab.restore();
    await settle();

    expect(tab.reloads).toHaveLength(1);
  });
});
