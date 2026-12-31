import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { isPanic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";
import type { InvitationRefusalCode } from "./-invitation-view.logic";

GlobalRegistrator.register({
  url: "https://app.example.test/auth/accept-invitation/invitation-1",
});
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { reportUnhandledAuthClientError } =
  await import("@/lib/account/auth-code-report");
const { InvitationRefusal } = await import("./-invitation-view");
const { isInNoOrganization, loadInvitationView } =
  await import("./-invitation-view.logic");

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Answers every request the way the invitation endpoint answers this one. */
const answerInvitationWith = (status: number, body: unknown) => {
  globalThis.fetch = Object.assign(
    async () =>
      await Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      ),
    { preconnect: () => undefined },
  );
};

const renderRefusal = async (code: InvitationRefusalCode) => {
  const root = createRootRoute();
  const invitation = createRoute({
    getParentRoute: () => root,
    path: "/auth/accept-invitation/$invitationId",
    component: () => (
      <InvitationRefusal code={code} email="person@example.test" />
    ),
  });
  const workspaces = createRoute({
    getParentRoute: () => root,
    path: "/workspaces",
  });
  const router = createRouter({
    history: createMemoryHistory({
      initialEntries: ["/auth/accept-invitation/invitation-1"],
    }),
    routeTree: root.addChildren([invitation, workspaces]),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test.each([
  ["organization_sign_in_required"],
  ["YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION"],
  ["EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION"],
] as const)("a 403 %s is a refusal, not a missing page", async (code) => {
  answerInvitationWith(403, { code, message: "Forbidden" });

  expect(await loadInvitationView("invitation-1")).toEqual({
    type: "refused",
    code,
  });
});

test("a company sign-in leaves the invitation open and returns to it in another tab", async () => {
  const open = spyOn(window, "open").mockReturnValue(null);
  try {
    await renderRefusal("organization_sign_in_required");
    fireEvent.click(
      await screen.findByText(messages.auth.sso.signInAnotherWay),
    );
    expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
      `/auth?reauth=1&redirectTo=${encodeURIComponent("/auth/accept-invitation/invitation-1")}`,
      "_blank",
    ]);
    expect(screen.queryByText(messages.common.signOut)).toBeNull();
  } finally {
    open.mockRestore();
  }
});

test("an invitation that does not exist stays not found", async () => {
  answerInvitationWith(404, {
    code: "INVITATION_NOT_FOUND",
    message: "Invitation not found",
  });

  expect(await loadInvitationView("invitation-1")).toEqual({ type: "missing" });
});

test("unexpected server errors during invitation lookup propagate instead of returning missing", async () => {
  answerInvitationWith(500, {
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal error",
  });

  const error = await rejectionOf(loadInvitationView("invitation-1"));
  expect(error).toBeInstanceOf(Error);
  expect(isPanic(error)).toBe(false);
});

const pendingInvitation = (role: string) => ({
  id: "invitation-1",
  organizationId: "organization-1",
  email: "person@example.test",
  role,
  status: "pending",
  inviterId: "user-1",
  expiresAt: "2030-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  organizationName: "Harbour Legal",
  organizationSlug: "harbour-legal",
  inviterEmail: "inviter@example.test",
});

/** What accepting answers: the invitation as used, and the membership. */
const acceptedInvitation = ({
  invited,
  kept,
}: {
  invited: string;
  kept: string;
}) => ({
  invitation: { ...pendingInvitation(invited), status: "accepted" },
  member: {
    id: "member-1",
    organizationId: "organization-1",
    userId: "user-2",
    role: kept,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
});

test("a pending invitation for a known role is shown", async () => {
  answerInvitationWith(200, pendingInvitation("member"));

  expect(await loadInvitationView("invitation-1")).toMatchObject({
    type: "invitation",
    invitation: { role: "member" },
  });
});

test("a role the app has no words for is a defect, not a sentence", async () => {
  answerInvitationWith(200, pendingInvitation("partner"));

  expect(isPanic(await rejectionOf(loadInvitationView("invitation-1")))).toBe(
    true,
  );
});

test("the wrong account sees whose session this is and can sign out", async () => {
  await renderRefusal("YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION");

  await screen.findByText(messages.auth.invitation.otherAddressTitle);
  screen.getByText(
    "You are signed in as person@example.test. Sign out, then sign in with the address the invitation was sent to.",
  );
  const calls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      calls.push(input instanceof Request ? input.url : input.toString());
      return await Promise.resolve(Response.json({ success: true }));
    },
    { preconnect: () => undefined },
  );

  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

  await waitFor(() => {
    expect(calls.some((url) => url.includes("/sign-out"))).toBe(true);
  });
});

test("an unverified account is told how to verify its address", async () => {
  await renderRefusal("EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION");

  await screen.findByText(messages.auth.invitation.unverifiedTitle);
  screen.getByText(
    "To verify person@example.test, sign out, then sign in with a one-time code sent to that address.",
  );
});

test.each([
  ["YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION"],
  ["EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION"],
])("%s is an expected answer, not a reported defect", (code) => {
  const reported: unknown[] = [];

  reportUnhandledAuthClientError(
    { code, message: "Forbidden", status: 403, statusText: "Forbidden" },
    (error) => {
      reported.push(error);
    },
    "https://api.example.test/api/auth/organization/get-invitation",
  );

  expect(reported).toEqual([]);
});

test.each([
  { destination: "/auth/joined", memberships: [], whose: "first" },
  {
    destination: "/workspaces",
    memberships: [{ id: "organization-2", name: "Harbrook" }],
    whose: "another",
  },
] as const)(
  "accepting $whose organization refreshes the session before $destination loads and never reads the consumed invitation again",
  async ({ destination, memberships }) => {
    const { InvitationPage } = await import("./-accept-invitation.page");
    const calls: string[] = [];
    let accepted = false;
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        calls.push(pathname);
        if (pathname.endsWith("/organization/get-invitation")) {
          // Accepting consumes the invitation, as the server does.
          return await Promise.resolve(
            accepted
              ? json(400, {
                  code: "INVITATION_NOT_FOUND",
                  message: "Invitation not found",
                })
              : json(200, pendingInvitation("member")),
          );
        }
        if (pathname.endsWith("/organization/accept-invitation")) {
          accepted = true;
          return await Promise.resolve(
            json(
              200,
              acceptedInvitation({ invited: "member", kept: "member" }),
            ),
          );
        }
        if (pathname.endsWith("/organization/list")) {
          return await Promise.resolve(json(200, memberships));
        }
        return await Promise.resolve(json(200, null));
      },
      { preconnect: () => undefined },
    );

    const root = createRootRoute();
    const invitation = createRoute({
      getParentRoute: () => root,
      path: "/auth/accept-invitation/$invitationId",
      beforeLoad: () => ({ signedInEmail: "person@example.test" }),
      loader: async ({ params }) => ({
        ...(await loadInvitationView(params.invitationId)),
        isFirstOrganization: await isInNoOrganization(),
      }),
      component: InvitationPage,
    });
    const next = createRoute({
      getParentRoute: () => root,
      path: destination,
      loader: () => {
        calls.push("loader");
      },
    });
    const router = createRouter({
      history: createMemoryHistory({
        initialEntries: ["/auth/accept-invitation/invitation-1"],
      }),
      routeTree: root.addChildren([invitation, next]),
    });
    await router.load();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <RouterProvider router={router} />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    const accept = (
      await screen.findByText(messages.auth.invitation.join)
    ).closest("button");
    if (accept === null) {
      throw new Error("The invitation offers no accept button");
    }
    fireEvent.click(accept);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(destination);
      expect(router.state.status).toBe("idle");
    });
    const acceptedAt = calls.findIndex((path) =>
      path.endsWith("/organization/accept-invitation"),
    );
    expect(acceptedAt).toBeGreaterThan(-1);
    // The destination reads the cached session, so the refresh lands first.
    const refreshedAt = calls.findIndex(
      (path, index) => index > acceptedAt && path.endsWith("/get-session"),
    );
    expect(refreshedAt).toBeGreaterThan(acceptedAt);
    expect(calls.indexOf("loader")).toBeGreaterThan(refreshedAt);
    expect(
      calls
        .slice(acceptedAt)
        .filter((path) => path.endsWith("/organization/get-invitation")),
    ).toEqual([]);
  },
);

test.each([
  {
    invited: "admin",
    kept: "member",
    reason:
      "Your role in Harbour Legal stays the same. An administrator can change it to admin.",
  },
  {
    invited: "owner",
    kept: "admin",
    reason:
      "Your role in Harbour Legal stays the same. An owner can change it to owner.",
  },
  { invited: "intern", kept: "member", reason: null },
] as const)(
  "a member with the role $kept who accepts an invitation as $invited learns what happens to their role",
  async ({ invited, kept, reason }) => {
    const { InvitationPage } = await import("./-accept-invitation.page");
    const calls: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        calls.push(pathname);
        if (pathname.endsWith("/organization/get-invitation")) {
          return await Promise.resolve(
            Response.json(pendingInvitation(invited)),
          );
        }
        if (pathname.endsWith("/organization/accept-invitation")) {
          return await Promise.resolve(
            Response.json(acceptedInvitation({ invited, kept })),
          );
        }
        return await Promise.resolve(Response.json(null));
      },
      { preconnect: () => undefined },
    );
    const root = createRootRoute();
    const invitation = createRoute({
      getParentRoute: () => root,
      path: "/auth/accept-invitation/$invitationId",
      beforeLoad: () => ({ signedInEmail: "person@example.test" }),
      loader: async ({ params }) => ({
        ...(await loadInvitationView(params.invitationId)),
        isFirstOrganization: false,
      }),
      component: InvitationPage,
    });
    const workspaces = createRoute({
      getParentRoute: () => root,
      path: "/workspaces",
    });
    const router = createRouter({
      history: createMemoryHistory({
        initialEntries: ["/auth/accept-invitation/invitation-1"],
      }),
      routeTree: root.addChildren([invitation, workspaces]),
    });
    await router.load();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <RouterProvider router={router} />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(await screen.findByText(messages.auth.invitation.join));

    if (reason !== null) {
      await screen.findByText(reason);
      expect(router.state.location.pathname).toBe(
        "/auth/accept-invitation/invitation-1",
      );
      expect(screen.queryByText(messages.common.decline)).toBeNull();
      const goToMatters = screen
        .getByText(messages.navigation.goToMatters)
        .closest("button");
      if (goToMatters === null) {
        throw new Error("The notice offers no way on");
      }
      await waitFor(() => {
        expect(goToMatters.getAttribute("aria-busy")).not.toBe("true");
      });
      fireEvent.click(goToMatters);
    }

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/workspaces");
      expect(router.state.status).toBe("idle");
    });
    expect(
      calls.filter((path) => path.endsWith("/organization/accept-invitation")),
    ).toHaveLength(1);
  },
);

test("retrying after organization activation fails skips re-accepting and hides Decline", async () => {
  const { InvitationPage } = await import("./-accept-invitation.page");
  const calls: string[] = [];
  let acceptCalls = 0;
  let setActiveAttempts = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      calls.push(pathname);
      if (pathname.endsWith("/organization/get-invitation")) {
        return await Promise.resolve(json(200, pendingInvitation("member")));
      }
      if (pathname.endsWith("/organization/accept-invitation")) {
        acceptCalls += 1;
        return await Promise.resolve(
          json(200, acceptedInvitation({ invited: "member", kept: "member" })),
        );
      }
      if (pathname.endsWith("/organization/set-active")) {
        setActiveAttempts += 1;
        if (setActiveAttempts === 1) {
          return await Promise.resolve(
            json(500, { code: "INTERNAL_SERVER_ERROR", message: "Try again" }),
          );
        }
        return await Promise.resolve(json(200, { id: "organization-1" }));
      }
      if (pathname.endsWith("/get-session")) {
        return await Promise.resolve(
          json(200, {
            session: {
              id: "session-1",
              userId: "user-2",
              activeOrganizationId: "organization-1",
            },
            user: { id: "user-2", email: "person@example.test" },
          }),
        );
      }
      return await Promise.resolve(json(200, []));
    },
    { preconnect: () => undefined },
  );

  const root = createRootRoute();
  const invitation = createRoute({
    getParentRoute: () => root,
    path: "/auth/accept-invitation/$invitationId",
    beforeLoad: () => ({ signedInEmail: "person@example.test" }),
    loader: async ({ params }) => {
      const view = await loadInvitationView(params.invitationId);
      if (view.type === "missing") {
        throw new Error("Expected pending invitation");
      }
      return { ...view, isFirstOrganization: false };
    },
    component: InvitationPage,
  });
  const workspaces = createRoute({
    getParentRoute: () => root,
    path: "/workspaces",
    component: () => <div />,
  });
  const router = createRouter({
    history: createMemoryHistory({
      initialEntries: ["/auth/accept-invitation/invitation-1"],
    }),
    routeTree: root.addChildren([invitation, workspaces]),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <RouterProvider router={router} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  const accept = (
    await screen.findByText(messages.auth.invitation.join)
  ).closest("button");
  if (accept === null) {
    throw new Error("The invitation offers no accept button");
  }
  fireEvent.click(accept);

  // After acceptInvitation succeeds and setActive fails, Decline disappears and
  // the primary button switches to Try again.
  const retryButton = (
    await screen.findByText(messages.common.tryAgain)
  ).closest("button");
  if (retryButton === null) {
    throw new Error("Expected Try again button after partial acceptance");
  }
  await waitFor(() => {
    expect(retryButton.getAttribute("aria-busy")).not.toBe("true");
  });
  expect(screen.queryByText(messages.common.decline)).toBeNull();
  expect(acceptCalls).toBe(1);

  fireEvent.click(retryButton);

  await waitFor(() => {
    expect(router.state.location.pathname).toBe("/workspaces");
    expect(router.state.status).toBe("idle");
  });
  // Retrying never re-submitted accept-invitation.
  expect(acceptCalls).toBe(1);
  expect(setActiveAttempts).toBe(2);
  expect(
    calls.filter((path) => path.endsWith("/organization/accept-invitation")),
  ).toHaveLength(1);
});
