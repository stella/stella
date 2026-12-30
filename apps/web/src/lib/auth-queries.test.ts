import { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";

import {
  PROFESSIONAL_USE_STATEMENT_VERSION,
  PROFESSIONAL_USE_STATUS,
  PROFESSIONAL_USE_TERMS_VERSION,
} from "@stll/api-contract/professional-use";
import { waitFor } from "@stll/test-kit";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  professionalUseOptions,
  refreshAuthQueries,
  roleOptions,
} from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { resetUserErrorReportDedupeForTests } from "@/lib/errors/user-toast";
import {
  ensureRouteQueryData,
  ROUTE_QUERY_STALE_TIME_MS,
} from "@/lib/react-query";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";

describe("professional-use route caching", () => {
  test("retains acceptance across route reads while isolating fresh query clients", async () => {
    const queryClient = new QueryClient();
    const freshQueryClient = new QueryClient();
    const now = new Date("2026-01-15T12:00:00.000Z");
    let fetchCount = 0;
    const options = {
      ...professionalUseOptions("accepted-user"),
      queryFn: async () => {
        fetchCount += 1;
        return {
          status: PROFESSIONAL_USE_STATUS.accepted,
          statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION,
          termsVersion: PROFESSIONAL_USE_TERMS_VERSION,
          acceptedAt: now.toISOString(),
        };
      },
    };

    setSystemTime(now);
    try {
      const accepted = await ensureRouteQueryData(queryClient, options);
      expect(accepted.status).toBe(PROFESSIONAL_USE_STATUS.accepted);
      expect(await ensureRouteQueryData(queryClient, options)).toEqual(
        accepted,
      );
      setSystemTime(now.getTime() + ROUTE_QUERY_STALE_TIME_MS + 1);
      expect(await ensureRouteQueryData(queryClient, options)).toEqual(
        accepted,
      );
      expect(fetchCount).toBe(1);

      expect(await ensureRouteQueryData(freshQueryClient, options)).toEqual(
        accepted,
      );
      expect(await ensureRouteQueryData(freshQueryClient, options)).toEqual(
        accepted,
      );
      expect(fetchCount).toBe(2);
    } finally {
      setSystemTime();
      queryClient.clear();
      freshQueryClient.clear();
    }
  });
});

describe("auth query refresh", () => {
  test("refreshes inactive session and role caches in owner order", async () => {
    const originalFetch = globalThis.fetch;
    const queryClient = new QueryClient();
    const uninstall = installSessionCacheGuard(queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => undefined,
      reloadDocumentAt: () => undefined,
    });
    let sessionFetchCount = 0;
    let roleFetchCount = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname.endsWith("/get-session")) {
          sessionFetchCount += 1;
          return Response.json({
            ...MEMBER_SESSION,
            session: {
              ...MEMBER_SESSION.session,
              activeOrganizationId: sessionFetchCount === 1 ? "org-a" : "org-b",
            },
          });
        }
        if (url.pathname.endsWith("/get-active-member-role")) {
          roleFetchCount += 1;
          return Response.json({
            role: roleFetchCount === 1 ? "owner" : "member",
          });
        }
        return panic(`Unexpected auth request: ${url.pathname}`);
      },
      { preconnect: () => undefined },
    );
    try {
      await queryClient.query(sessionOptions);
      await queryClient.query(roleOptions);
      expect(
        queryClient.getQueryCache().find(sessionOptions)?.getObserversCount(),
      ).toBe(0);
      expect(
        queryClient.getQueryCache().find(roleOptions)?.getObserversCount(),
      ).toBe(0);
      await refreshAuthQueries(queryClient);
      expect(sessionFetchCount).toBe(2);
      expect(roleFetchCount).toBe(2);
      expect(
        queryClient.getQueryData(sessionOptions.queryKey)?.session
          .activeOrganizationId,
      ).toBe("org-b");
      expect(queryClient.getQueryData(roleOptions.queryKey)).toBe("member");
      expect(
        queryClient.getQueryCache().find(roleOptions)?.getObserversCount(),
      ).toBe(0);
    } finally {
      uninstall();
      queryClient.clear();
      globalThis.fetch = originalFetch;
    }
  });

  test("reads the stored session, not its cached copy", async () => {
    const originalFetch = globalThis.fetch;
    const queryClient = new QueryClient();
    const uninstall = installSessionCacheGuard(queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => undefined,
      reloadDocumentAt: () => undefined,
    });
    const answered: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const endpoint = url.pathname.split("/").at(-1) ?? "";
        answered.push(endpoint);
        if (endpoint === "get-active-member-role") {
          return Response.json({ role: "owner" });
        }
        const cached = url.searchParams.get("disableCookieCache") !== "true";
        return Response.json({
          ...MEMBER_SESSION,
          session: {
            ...MEMBER_SESSION.session,
            activeOrganizationId: cached ? "org-a" : null,
          },
        });
      },
      { preconnect: () => undefined },
    );
    try {
      await queryClient.query(sessionOptions);
      await queryClient.query(roleOptions);
      answered.length = 0;
      await refreshAuthQueries(queryClient);
      expect(answered).toEqual(["get-session"]);
      expect(
        queryClient.getQueryData(sessionOptions.queryKey)?.session
          .activeOrganizationId,
      ).toBeNull();
    } finally {
      uninstall();
      queryClient.clear();
      globalThis.fetch = originalFetch;
    }
  });
});

describe("the first firm after sign-in", () => {
  test.each([
    { previous: null, zone: "Europe/Prague", stored: "UTC", saves: 1 },
    {
      previous: null,
      zone: "Europe/Prague",
      stored: "UTC",
      saves: 1,
      mode: "refused",
    },
    {
      previous: null,
      zone: "Europe/Prague",
      stored: "UTC",
      saves: 1,
      mode: "unhandled",
    },
    {
      previous: null,
      zone: "Europe/Prague",
      stored: "UTC",
      saves: 1,
      mode: "offline",
    },
    {
      previous: null,
      zone: "Europe/Prague",
      stored: "UTC",
      saves: 2,
      mode: "parallel",
    },
    {
      previous: null,
      zone: "Europe/Prague",
      stored: "UTC",
      saves: 0,
      mode: "other-account",
    },
    { previous: "another", zone: "Europe/Prague", stored: "UTC", saves: 0 },
    { previous: null, zone: "UTC", stored: "UTC", saves: 0 },
    { previous: null, zone: "Unknown/Zone", stored: "UTC", saves: 0 },
    {
      previous: null,
      zone: "Europe/Prague",
      stored: "Europe/London",
      saves: 0,
    },
  ])("reopened picker %j", async (example) => {
    const { previous, zone, stored, saves } = example;
    const mode = "mode" in example ? example.mode : "single";
    const report = spyOn(getAnalytics(), "captureError");
    const otherTab = new QueryClient();
    const originalFetch = globalThis.fetch;
    const client = new QueryClient();
    const resolve = Intl.DateTimeFormat.prototype.resolvedOptions;
    const clock = spyOn(
      Intl.DateTimeFormat.prototype,
      "resolvedOptions",
    ).mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...resolve.call(this), timeZone: zone };
    });
    const writes: unknown[] = [];
    const user = { ...MEMBER_SESSION.user, timezoneId: stored };
    let open: string | null = previous;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        if (path.endsWith("/get-session")) {
          const id = mode === "other-account" && open ? "other-user" : user.id;
          return Response.json({
            user: { ...user, id },
            session: {
              ...MEMBER_SESSION.session,
              userId: id,
              activeOrganizationId: open,
            },
          });
        }
        if (path.endsWith("/update-user")) {
          writes.push(await req.json());
          if (mode === "offline") {
            return await Promise.reject(new TypeError("Failed to fetch"));
          }
          if (mode === "unhandled") {
            return Response.json(
              { code: "BAD_REQUEST", message: "Cannot save preference" },
              { status: 400 },
            );
          }
          if (mode === "refused") {
            return Response.json(
              { code: "INVALID_RESOURCE", message: "Cannot save preference" },
              { status: 400 },
            );
          }
          return Response.json({ status: true });
        }
        return panic(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      // The email tab has gone. This tab has only its own fresh session.
      await client.query(sessionOptions);
      if (mode === "parallel") {
        await otherTab.query(sessionOptions);
      }
      open = "first";
      await Promise.all([
        refreshAuthQueries(client),
        mode === "parallel" ? refreshAuthQueries(otherTab) : undefined,
      ]);
      expect(
        client.getQueryData(sessionOptions.queryKey)?.session
          .activeOrganizationId,
      ).toBe("first");
      if (saves) {
        await waitFor(() => (writes.length === saves ? writes : undefined), {
          description: "the detected time zone",
        });
      }
      if (mode === "refused" || mode === "offline" || mode === "unhandled") {
        await waitFor(() => report.mock.calls.length || undefined, {
          description: "the failed preference was reported",
        });
        expect(report).toHaveBeenCalledTimes(1);
        const handlerId =
          mode === "offline"
            ? "detached:session.sign-in-time-zone"
            : "session.sign-in-time-zone:failure";
        expect(report).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining(
            mode === "unhandled"
              ? { fingerprintKey: "reportUserVisibleError:failure" }
              : {
                  fingerprintKey: handlerId,
                  scope: { type: "handler", handlerId },
                },
          ),
        );
      }
      expect(writes).toEqual(
        Array.from({ length: saves }, () => ({ timezoneId: zone })),
      );
      if (mode === "parallel") {
        expect(
          otherTab.getQueryData(sessionOptions.queryKey)?.session
            .activeOrganizationId,
        ).toBe("first");
      }
    } finally {
      resetUserErrorReportDedupeForTests();
      report.mockRestore();
      otherTab.clear();
      clock.mockRestore();
      client.clear();
      globalThis.fetch = originalFetch;
    }
  });
});
