import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { browserStorage } from "@/lib/account/browser-storage";

const sessionArea = () =>
  browserStorage("session") ?? panic("Test requires session browser storage");

GlobalRegistrator.register({ url: "http://localhost:3000/frame" });

const { QueryClient } = await import("@tanstack/react-query");
const { rootKeys } = await import("@/lib/auth-query-options");
const { installSessionChangeListener } =
  await import("@/lib/account/session-change-listener");
const { endSessionPage, listenForSessionDocumentRestore } =
  await import("@/lib/account/session-document");
const { holdUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { setLeavePhase } = await import("@/hooks/open-work");
const { leaveOpenWork } = await import("@/hooks/settle-open-work");
const { claimPage, setPageHost } = await import("@/lib/account/page-document");
const {
  endDeletedAccountSession,
  leaveOrganizationPage,
  openOrganization,
  signOutAndRelease,
} = await import("@/lib/account/session-change");
const { SESSION_CHANGE } = await import("@/lib/account/session-signal");
const { installUserScopedStorage } =
  await import("@/lib/account/install-user-scoped-storage");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");

const originalFetch = globalThis.fetch;
let sessionReads = 0;
let answersRequests = false;
globalThis.fetch = Object.assign(
  async () => {
    sessionReads += 1;
    return answersRequests
      ? Response.json({ success: true })
      : Response.json({ message: "unavailable" }, { status: 503 });
  },
  { preconnect: () => undefined },
);

beforeEach(() => {
  document.documentElement.hidden = false;
  sessionArea().clear();
  releaseUserStorage();
  sessionReads = 0;
});

afterEach(() => {
  answersRequests = false;
  setPageHost(null);
  setLeavePhase("idle");
  document.documentElement.hidden = false;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const installOwner = (userId: string | null) => {
  const queryClient = new QueryClient();
  const stop = installUserScopedStorage(queryClient);
  queryClient.setQueryData(
    rootKeys.session,
    userId === null ? null : { user: { id: userId } },
  );
  stop();
  return queryClient;
};

const pageShow = (persisted: boolean) => {
  // The DOM harness exposes PageTransitionEvent as Event.
  const event = new PageTransitionEvent("pageshow");
  Object.defineProperty(event, "persisted", { value: persisted });
  expect(event.persisted).toBe(persisted);
  return event;
};

describe("session document restoration", () => {
  test.each([
    { current: "member-one", stored: "u:member-one", restored: true },
    { current: "member-one", stored: "u:member-two", restored: false },
    { current: "member-one", stored: "visitor", restored: false },
    { current: "member-one", stored: null, restored: false },
    { current: null, stored: "visitor", restored: false },
    { current: null, stored: "u:member-one", restored: false },
  ])(
    "restores according to the current owner: %j",
    ({ current, stored, restored }) => {
      installOwner(current);
      if (stored === null) {
        sessionArea().removeItem("stella.storage-owner");
      } else {
        sessionArea().setItem("stella.storage-owner", stored);
      }
      let resumed = 0;
      const reload = spyOn(window.location, "reload").mockImplementation(() => {
        expect(document.documentElement.hidden).toBe(true);
      });
      const stop = listenForSessionDocumentRestore(() => {
        resumed += 1;
      });
      try {
        window.dispatchEvent(pageShow(true));

        expect(resumed).toBe(restored ? 1 : 0);
        expect(reload).toHaveBeenCalledTimes(restored ? 0 : 1);
        expect(document.documentElement.hidden).toBe(!restored);
      } finally {
        stop();
        reload.mockRestore();
      }
    },
  );

  test("ordinary page display leaves the document visible", () => {
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    let resumed = 0;
    const stop = listenForSessionDocumentRestore(() => {
      resumed += 1;
    });
    try {
      window.dispatchEvent(pageShow(false));

      expect(resumed).toBe(0);
      expect(reload).not.toHaveBeenCalled();
      expect(document.documentElement.hidden).toBe(false);
    } finally {
      stop();
      reload.mockRestore();
    }
  });

  test("released owners start a new document without a session read", () => {
    const queryClient = installOwner("member-one");
    const reload = spyOn(window.location, "reload").mockImplementation(() => {
      expect(document.documentElement.hidden).toBe(true);
    });
    const stop = installSessionChangeListener(queryClient, {
      endPage: () => undefined,
      listen: () => () => undefined,
      onRestore: listenForSessionDocumentRestore,
      isHidden: () => false,
      onVisible: () => () => undefined,
      reloadDocument: () => window.location.reload(),
    });
    try {
      releaseUserStorage();
      window.dispatchEvent(pageShow(true));

      expect(reload).toHaveBeenCalledTimes(1);
      expect(document.documentElement.hidden).toBe(true);
      expect(sessionReads).toBe(0);
    } finally {
      stop();
      reload.mockRestore();
      queryClient.clear();
    }
  });

  test("the subscription ends when removed", () => {
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    const stop = listenForSessionDocumentRestore(() => undefined);
    stop();
    try {
      window.dispatchEvent(pageShow(true));

      expect(reload).not.toHaveBeenCalled();
      expect(document.documentElement.hidden).toBe(false);
    } finally {
      reload.mockRestore();
    }
  });
});

/** Whether the browser asks before it drops the page. */
const isAsked = () =>
  !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

/** Every way a session or its organization ends, up to the moment the browser
 *  goes on to the next document. */
const ENDINGS: Record<string, (loads: () => void) => Promise<void>> = {
  "a sign-out": async (loads) => {
    await leaveOpenWork(async (left) => {
      await signOutAndRelease(left);
      loads();
    });
  },
  "a sign-out in another tab": async (loads) => {
    const queryClient = installOwner("member-one");
    const left = Promise.withResolvers<undefined>();
    const stop = installSessionChangeListener(queryClient, {
      listen: (onSignal) => {
        onSignal(SESSION_CHANGE.signedOut);
        return () => undefined;
      },
      onRestore: () => () => undefined,
      isHidden: () => false,
      onVisible: () => () => undefined,
      endPage: endSessionPage,
      reloadDocument: () => {
        expect(document.documentElement.hidden).toBe(true);
        loads();
        left.resolve(undefined);
      },
    });
    await left.promise;
    stop();
    queryClient.clear();
  },
  "the deletion of the account": async (loads) => {
    await endDeletedAccountSession("member-one");
    loads();
  },
  "another organization": async () => {
    await leaveOpenWork(async (left) => {
      const opened = await openOrganization({
        left,
        organizationId: "organization-two",
        href: () => "/workspaces",
      });
      expect(opened.isOk()).toBe(true);
    });
  },
  "leaving the organization": async () => {
    await leaveOrganizationPage("leave");
  },
  "a stored page whose member is gone": async (loads) => {
    sessionArea().removeItem("stella.storage-owner");
    const reload = spyOn(window.location, "reload").mockImplementation(loads);
    const stop = listenForSessionDocumentRestore(() => undefined);
    window.dispatchEvent(pageShow(true));
    stop();
    reload.mockRestore();
    await Promise.resolve();
  },
};

const expectSilentOnceOver = async (
  surface: Parameters<typeof holdUnsavedWork>[0],
  end: (loads: () => void) => Promise<void>,
) => {
  answersRequests = true;
  setLeavePhase("idle");
  const asked: boolean[] = [];
  const loads = () => {
    asked.push(isAsked());
  };
  setPageHost({
    readSession: async () => await Promise.resolve(null),
    authFlowStep: () => null,
    openDocument: async () => {
      await Promise.resolve();
      loads();
    },
    isTypedTextHeld: () => false,
  });
  claimPage({ userId: "member-one", organizationId: "organization-one" });
  installOwner("member-one").clear();
  const release = holdUnsavedWork(surface);
  try {
    expect(isAsked(), "the browser asks while the session lasts").toBe(true);
    await end(loads);
    expect(asked, `${surface} while the next page loads`).toEqual([false]);
    expect(isAsked(), `${surface} later`).toBe(false);
  } finally {
    release();
  }
};

for (const [name, end] of Object.entries(ENDINGS)) {
  test(`nothing on the page asks once ${name} has ended it`, async () => {
    await expectSilentOnceOver("chat-draft", end);
    document.documentElement.hidden = false;
    await expectSilentOnceOver("skill-editor", end);
    document.documentElement.hidden = false;
    await expectSilentOnceOver("file-upload", end);
  });
}

test("an upload is asked about until the server has ended the session", async () => {
  const release = holdUnsavedWork("file-upload");
  try {
    await leaveOpenWork(async (left) => {
      expect(isAsked()).toBe(true);
      // The server does not answer, so the page keeps its session.
      expect((await signOutAndRelease(left)).error).not.toBeNull();
    });
    expect(isAsked()).toBe(true);
  } finally {
    release();
  }
});
