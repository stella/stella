import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/frame" });

const originalFetch = globalThis.fetch;
let responseStatus = 200;
let requestCount = 0;
const fakeFetch = async () => {
  requestCount += 1;
  expect(document.documentElement.hidden).toBe(false);
  return Response.json(
    responseStatus === 200 ? { success: true } : { message: "unavailable" },
    { status: responseStatus },
  );
};
globalThis.fetch = Object.assign(fakeFetch, { preconnect: () => undefined });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { useEndedSessionSignOut, useSignOut } =
  await import("@/hooks/use-sign-out");
const { useUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { leaveOpenWork, settleBeforeSessionChange } =
  await import("@/hooks/settle-open-work");
const { registerOpenWork } = await import("@/hooks/open-work");
const { OpenWorkQuestionHost } =
  await import("@/routes/-open-work-question-host");
const { signOutAndRelease } = await import("@/lib/account/session-change");
const { releaseUserStorage, storageOwner } =
  await import("@/lib/account/user-scoped-storage");

const messages = await loadLocaleMessages("en");

beforeEach(() => {
  document.documentElement.hidden = false;
  requestCount = 0;
  releaseUserStorage();
});

afterEach(async () => await act(async () => cleanup()));
afterAll(async () => {
  document.documentElement.hidden = false;
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test.each([200, 503])(
  "updates document visibility after sign-out: %i",
  async (status) => {
    responseStatus = status;

    const outcome = await leaveOpenWork(signOutAndRelease);

    expect(outcome.type === "ran" && outcome.result.error === null).toBe(
      status === 200,
    );
    expect(document.documentElement.hidden).toBe(status === 200);
    expect(storageOwner()).toEqual({ kind: "visitor" });
  },
);

test("an answer about open work holds for one session change", async () => {
  responseStatus = 503;
  const outcome = await settleBeforeSessionChange(
    async (left) => await Promise.resolve(left),
  );
  const earlier = outcome.type === "ran" ? outcome.result : panic("Stayed");
  expect(
    (
      await Result.tryPromise(async () => await signOutAndRelease(earlier))
    ).isErr(),
  ).toBe(true);
});

const SIGN_OUT = "Sign out";
const STAY = "Stay";

const withProviders = (page: ReactNode) => (
  <AnalyticsContext value={noopAnalytics}>
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {page}
      </IntlProvider>
    </QueryClientProvider>
  </AnalyticsContext>
);

/** An open editor on a page that can sign out. */
const EditorPage = () => {
  const { mutate } = useSignOut();
  const blocker = useUnsavedWork({
    surface: "playbook-editor",
    guard: "confirm-navigation",
    isDirty: true,
  });
  return (
    <>
      <button onClick={() => mutate()} type="button">
        {SIGN_OUT}
      </button>
      {blocker.status === "blocked" ? (
        <button onClick={blocker.reset} type="button">
          {STAY}
        </button>
      ) : null}
    </>
  );
};

test("signing out asks the open editor first, and staying sends nothing", async () => {
  const router = createRouter({
    routeTree: createRootRoute({ component: EditorPage }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(withProviders(<RouterProvider router={router} />));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: SIGN_OUT }));
  });
  const stay = await screen.findByRole("button", { name: STAY });
  expect(requestCount).toBe(0);

  await act(async () => {
    fireEvent.click(stay);
  });
  expect(screen.queryByRole("button", { name: STAY })).toBeNull();
  expect(requestCount).toBe(0);
  expect(document.documentElement.hidden).toBe(false);
});

test("typed text is asked about at sign-out after the first load failed", async () => {
  let loads = 0;
  const loadOwner = async () => {
    loads += 1;
    return loads === 1
      ? await Promise.reject(new TypeError("The connection was lost"))
      : await import("@/hooks/settle-open-work");
  };
  const TypedTextPage = () => {
    const { mutate } = useSignOut({ loadOwner });
    return (
      <>
        <button onClick={() => mutate()} type="button">
          {SIGN_OUT}
        </button>
        <OpenWorkQuestionHost />
      </>
    );
  };
  const release = registerOpenWork({
    asks: "with-the-rest",
    isUnsaved: () => true,
  });
  const router = createRouter({
    routeTree: createRootRoute({ component: TypedTextPage }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(withProviders(<RouterProvider router={router} />));
  const signOut = async () =>
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: SIGN_OUT }));
    });

  await signOut();
  expect(loads).toBe(1);
  expect(requestCount).toBe(0);

  await signOut();
  const stay = await screen.findByRole("button", {
    name: messages.common.goBackToEditing,
  });
  expect(requestCount).toBe(0);
  await act(async () => {
    fireEvent.click(stay);
  });
  expect(requestCount).toBe(0);
  release();
});

test.each([
  ["open", useSignOut],
  ["ended", useEndedSessionSignOut],
])(
  "signing in after an %s session returns to the page with its query",
  async (_, useLeave) => {
    responseStatus = 200;
    const LeavingPage = () => {
      const { mutate } = useLeave();
      return (
        <button onClick={() => mutate()} type="button">
          {SIGN_OUT}
        </button>
      );
    };
    const router = createRouter({
      routeTree: createRootRoute({
        component: LeavingPage,
        notFoundComponent: LeavingPage,
      }),
      history: createMemoryHistory({
        initialEntries: ["/matters/42?entity=7&panel=versions"],
      }),
    });
    await router.load();
    const navigate = spyOn(router, "navigate").mockResolvedValue();
    try {
      render(withProviders(<RouterProvider router={router} />));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: SIGN_OUT }));
      });

      await waitFor(() =>
        expect(navigate).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "/auth",
            search: { redirectTo: "/matters/42?entity=7&panel=versions" },
          }),
        ),
      );
    } finally {
      navigate.mockRestore();
    }
  },
);
