import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DataTag } from "@tanstack/react-query";
import { afterAll, describe, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// A DOM for this file only: the guard's modules read browser globals.
GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { QueryClient } = await import("@tanstack/react-query");
const { isRedirect } = await import("@tanstack/react-router");
const { panic, Result } = await import("better-result");
const { hasCurrentAuthQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { connectOpenPage } = await import("@/lib/account/held-step");
const { offerNoticePlace, pageNotices } =
  await import("@/lib/account/page-notices");
const { guardProtectedStep, loadProtectedContext } =
  await import("@/routes/-protected-guard");
const { requireProfessionalUseForSignedInRoute } =
  await import("@/routes/-auth-context");
const { getOauthHashFragment } = await import("@/lib/oauth-provider");

afterAll(async () => {
  await unregisterDomEnvironment();
});

type SessionData =
  typeof sessionOptions.queryKey extends DataTag<unknown, infer TData, unknown>
    ? NonNullable<TData>
    : never;

const SIGNED_AT = new Date("2026-01-01T00:00:00Z");
const MEMBER_SESSION = {
  session: {
    activeOrganizationId: "org_1",
    createdAt: SIGNED_AT,
    expiresAt: new Date("2027-01-01T00:00:00Z"),
    id: "session_1",
    token: "token",
    updatedAt: SIGNED_AT,
    userId: "user_1",
  },
  user: {
    createdAt: SIGNED_AT,
    email: "member@example.test",
    emailVerified: true,
    id: "user_1",
    locale: "en",
    name: "Member",
    timezoneId: "UTC",
    twoFactorEnabled: false,
    updatedAt: SIGNED_AT,
  },
} satisfies SessionData;

/**
 * Answers the account reads the guard makes: the professional-use statement
 * and the active organization's two-factor requirement. Any other request
 * fails the test.
 */
const accountAnswers = ({
  professionalUse,
  twoFactor,
}: {
  professionalUse: "accepted" | "required";
  twoFactor: "not_required" | "setup_required";
}) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0]) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        switch (url.pathname) {
          case "/v1/me/professional-use":
            return Response.json(
              professionalUse === "accepted"
                ? {
                    status: "accepted",
                    statementVersion: "fixture",
                    termsVersion: "fixture",
                    acceptedAt: SIGNED_AT.toISOString(),
                  }
                : { status: "required" },
            );
          case "/v1/me/two-factor-requirement":
            return Response.json({ status: twoFactor });
          default:
            return panic(`unexpected request ${url.pathname}`);
        }
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

/** Answers the professional-use read as an account that has not accepted. */
const statementRequired = () =>
  accountAnswers({ professionalUse: "required", twoFactor: "not_required" });

describe("signed-in route guard", () => {
  test("sends an account that has not accepted the professional-use statement to accept it, before anything signed-in loads", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const fetch = statementRequired();
    try {
      const guarded = await Result.tryPromise({
        try: async () =>
          await loadProtectedContext({
            context: { queryClient },
            location: {
              hash: "",
              pathname: "/workspaces",
              searchStr: "?view=list",
            },
          }),
        catch: (thrown) => thrown,
      });

      expect(Result.isError(guarded)).toBe(true);
      const thrown = Result.isError(guarded) ? guarded.error : undefined;
      expect(isRedirect(thrown)).toBe(true);
      expect(thrown).toMatchObject({
        options: {
          to: "/auth/professional-use",
          search: { redirectTo: "/workspaces?view=list" },
        },
      });
      // Nothing signed-in was requested for an account the API still refuses;
      // the account's own two-factor requirement shares the request wave.
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.queryKey.slice(0, 2).join("/"))
          .toSorted(),
      ).toEqual([
        "professional-use/user_1",
        "session",
        "two-factor-requirement/user_1",
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test("holds a member whose organization requires two-factor on account security, and loads nothing of the organization there", async () => {
    for (const pathname of ["/workspaces", "/settings/organization/members"]) {
      const queryClient = new QueryClient();
      queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
      const fetch = accountAnswers({
        professionalUse: "accepted",
        twoFactor: "setup_required",
      });
      try {
        const guarded = await Result.tryPromise({
          try: async () =>
            await loadProtectedContext({
              context: { queryClient },
              location: { hash: "", pathname, searchStr: "" },
            }),
          catch: (thrown) => thrown,
        });
        const thrown = Result.isError(guarded) ? guarded.error : undefined;
        expect(isRedirect(thrown)).toBe(true);
        expect(thrown).toMatchObject({
          options: { to: "/settings/account/security" },
        });
      } finally {
        fetch.mockRestore();
        queryClient.clear();
      }
    }

    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const fetch = accountAnswers({
      professionalUse: "accepted",
      twoFactor: "setup_required",
    });
    try {
      const context = await loadProtectedContext({
        context: { queryClient },
        location: {
          hash: "",
          pathname: "/settings/account/security",
          searchStr: "",
        },
      });
      expect(context.user.id).toBe("user_1");
      // Only the account's own reads; the organization would refuse the rest.
      expect(
        fetch.mock.calls
          .map(
            ([input]) =>
              new URL(input instanceof Request ? input.url : String(input))
                .pathname,
          )
          .toSorted(),
      ).toEqual(["/v1/me/professional-use", "/v1/me/two-factor-requirement"]);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test("an OAuth step sends the account to the statement with its signed request, and nothing else from the fragment", async () => {
    const signedQuery =
      "client_id=client-123&state=s1&exp=1700000000&sig=abc123";
    const cases = [
      {
        hash: getOauthHashFragment(signedQuery),
        redirectTo: `/auth/organization#${getOauthHashFragment(signedQuery)}`,
      },
      { hash: "desktop_link=secret", redirectTo: "/auth/organization" },
    ];
    for (const { hash, redirectTo } of cases) {
      const queryClient = new QueryClient();
      queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
      const fetch = statementRequired();
      try {
        const guarded = await Result.tryPromise({
          try: async () =>
            await requireProfessionalUseForSignedInRoute({
              queryClient,
              location: { hash, pathname: "/auth/organization", searchStr: "" },
            }),
          catch: (thrown) => thrown,
        });
        const thrown = Result.isError(guarded) ? guarded.error : undefined;
        expect(isRedirect(thrown)).toBe(true);
        expect(thrown).toMatchObject({
          options: {
            to: "/auth/professional-use",
            search: { redirectTo },
          },
        });
      } finally {
        fetch.mockRestore();
        queryClient.clear();
      }
    }
  });

  test("reuses professional-use state returned by two-factor-requirement without a second request", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const requestedPaths: string[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          requestedPaths.push(url.pathname);
          if (url.pathname === "/v1/me/two-factor-requirement") {
            return Response.json({
              status: "not_required",
              professionalUse: { status: "required" },
            });
          }
          return panic(`unexpected request ${url.pathname}`);
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      const guarded = await Result.tryPromise({
        try: async () =>
          await loadProtectedContext({
            context: { queryClient },
            location: { hash: "", pathname: "/workspaces", searchStr: "" },
          }),
        catch: (thrown) => thrown,
      });
      const thrown = Result.isError(guarded) ? guarded.error : undefined;
      expect(isRedirect(thrown)).toBe(true);
      expect(thrown).toMatchObject({
        options: { to: "/auth/professional-use" },
      });
      expect(requestedPaths).toEqual(["/v1/me/two-factor-requirement"]);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test("honors accepted professional-use cache even when two-factor-requirement cached required earlier", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const { professionalUseOptions } = await import("@/lib/auth-queries");
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          if (url.pathname === "/v1/me/two-factor-requirement") {
            return Response.json({
              status: "not_required",
              professionalUse: { status: "required" },
            });
          }
          return Response.json({});
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      // First load caches two-factor-requirement with professionalUse: required.
      const first = await Result.tryPromise({
        try: async () =>
          await loadProtectedContext({
            context: { queryClient },
            location: { hash: "", pathname: "/workspaces", searchStr: "" },
          }),
        catch: (thrown) => thrown,
      });
      expect(isRedirect(Result.isError(first) ? first.error : undefined)).toBe(
        true,
      );

      // User accepts on /auth/professional-use, updating professionalUseOptions.
      queryClient.setQueryData(
        professionalUseOptions(MEMBER_SESSION.session.userId).queryKey,
        {
          status: "accepted",
          statementVersion: "fixture",
          termsVersion: "fixture",
          acceptedAt: SIGNED_AT.toISOString(),
        },
      );

      // Navigating back to /workspaces must admit the user instead of looping.
      const second = await loadProtectedContext({
        context: { queryClient },
        location: { hash: "", pathname: "/workspaces", searchStr: "" },
      });
      expect(second.user.id).toBe(MEMBER_SESSION.session.userId);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test("seeds roleOptions with current owner from piggybacked two-factor-requirement role and skips get-active-member-role", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const requestedPaths: string[] = [];
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          requestedPaths.push(url.pathname);
          if (url.pathname === "/v1/me/two-factor-requirement") {
            return Response.json({
              status: "not_required",
              professionalUse: {
                status: "accepted",
                statementVersion: "fixture",
                termsVersion: "fixture",
                acceptedAt: SIGNED_AT.toISOString(),
              },
              role: "admin",
            });
          }
          return Response.json({});
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await loadProtectedContext({
        context: { queryClient },
        location: { hash: "", pathname: "/workspaces", searchStr: "" },
      });
      expect(queryClient.getQueryData(roleOptions.queryKey)).toBe("admin");
      const roleQuery = queryClient
        .getQueryCache()
        .find({ queryKey: roleOptions.queryKey, exact: true });
      expect(roleQuery).toBeDefined();
      if (roleQuery !== undefined) {
        expect(hasCurrentAuthQueryOwner(queryClient, roleQuery)).toBe(true);
      }
      expect(requestedPaths).not.toContain(
        "/api/auth/organization/get-active-member-role",
      );
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test("does not seed roleOptions when the active organization changes while two-factor-requirement is in flight", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          const url = new URL(
            input instanceof Request ? input.url : String(input),
          );
          if (url.pathname === "/v1/me/two-factor-requirement") {
            // Simulate an org switch while the request is in flight.
            const switchedSession: SessionData = {
              ...MEMBER_SESSION,
              session: {
                ...MEMBER_SESSION.session,
                activeOrganizationId: "org_2",
              },
            };
            queryClient.setQueryData(sessionOptions.queryKey, switchedSession);
            return Response.json({
              status: "not_required",
              professionalUse: {
                status: "accepted",
                statementVersion: "fixture",
                termsVersion: "fixture",
                acceptedAt: SIGNED_AT.toISOString(),
              },
              role: "owner",
            });
          }
          return Response.json({});
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    try {
      await loadProtectedContext({
        context: { queryClient },
        location: { hash: "", pathname: "/workspaces", searchStr: "" },
      });
      expect(queryClient.getQueryData(roleOptions.queryKey)).toBeUndefined();
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test("preserves a newer roleOptions value instead of overwriting it with an older cached two-factor-requirement role", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const { twoFactorRequirementOptions } =
      await import("@/lib/account/two-factor-requirement");
    const olderAt = new Date("2099-01-01T00:00:00Z").getTime();
    const newerAt = new Date("2099-01-01T00:01:00Z").getTime();
    queryClient.setQueryData(
      twoFactorRequirementOptions({
        userId: MEMBER_SESSION.session.userId,
        organizationId: MEMBER_SESSION.session.activeOrganizationId,
      }).queryKey,
      {
        status: "not_required",
        professionalUse: {
          status: "accepted",
          statementVersion: "fixture",
          termsVersion: "fixture",
          acceptedAt: SIGNED_AT.toISOString(),
        },
        role: "member",
      },
      { updatedAt: olderAt },
    );
    queryClient.setQueryData(roleOptions.queryKey, "owner", {
      updatedAt: newerAt,
    });
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({}),
    );
    try {
      await loadProtectedContext({
        context: { queryClient },
        location: { hash: "", pathname: "/workspaces", searchStr: "" },
      });
      expect(queryClient.getQueryData(roleOptions.queryKey)).toBe("owner");
      expect(
        queryClient.getQueryState(roleOptions.queryKey)?.dataUpdatedAt,
      ).toBe(newerAt);
    } finally {
      fetch.mockRestore();
      queryClient.clear();
    }
  });

  test.each([
    { cause: "stay", step: "waits", waits: true },
    { cause: "enter", step: "fails", waits: false },
  ] as const)(
    "when the account check gets no answer, a step with the cause $cause $step",
    async ({ cause, waits }) => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
      connectOpenPage({
        isLeft: () => true,
        holdsWork: () => false,
        askToLeave: async () => await Promise.resolve(true),
      });
      const leave = offerNoticePlace();
      const fetch = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async () =>
            await Promise.resolve(new Response("{}", { status: 503 })),
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      const controller = new AbortController();
      const ended = Promise.allSettled([
        guardProtectedStep({
          abortController: controller,
          cause,
          context: { queryClient },
          location: {
            hash: "",
            pathname: "/workspaces",
            searchStr: "",
          },
          preload: false,
        }),
      ]).then(() => "ended");
      const noticed = Promise.withResolvers<string>();
      const unsubscribe = pageNotices.subscribe(({ step }) => {
        if (step?.action !== undefined) {
          noticed.resolve("waits");
        }
      });
      try {
        expect(await Promise.race([ended, noticed.promise])).toBe(
          waits ? "waits" : "ended",
        );
      } finally {
        controller.abort();
        await ended;
        unsubscribe();
        leave();
        fetch.mockRestore();
        queryClient.clear();
      }
    },
  );
});
