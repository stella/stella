import {
  CancelledError,
  onlineManager,
  QueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { settledWithin } from "@stll/test-kit";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { twoFactorRequirementKeys } from "@/lib/account/two-factor-requirement";
import { getAnalytics } from "@/lib/analytics/provider";
import { professionalUseOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import {
  loadAuthContext,
  loadAuthContextForRootRedirect,
  requireProfessionalUseForSignedInRoute,
} from "@/routes/-auth-context";

describe("auth context query outcomes", () => {
  test("propagates the original query rejection after capturing it once", async () => {
    const queryClient = new QueryClient();
    const failure = new Error("Session query unavailable");
    const query = spyOn(queryClient, "query").mockRejectedValue(failure);
    const captureError = spyOn(
      getAnalytics(),
      "captureError",
    ).mockImplementation(() => {});

    try {
      const result = await Result.tryPromise({
        try: async () => await loadAuthContext(queryClient),
        catch: (error) => error,
      });
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBe(failure);
      }
      expect(query).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledWith(failure, {
        fingerprintKey: "loadAuthContext:failure",
        scope: { type: "handler", handlerId: "loadAuthContext:failure" },
      });
    } finally {
      query.mockRestore();
      captureError.mockRestore();
      queryClient.clear();
    }
  });

  test("keeps the signed-out fallback local to the root redirect", async () => {
    const queryClient = new QueryClient();
    const failure = new Error("Session query unavailable");
    const query = spyOn(queryClient, "query").mockRejectedValue(failure);
    const captureError = spyOn(
      getAnalytics(),
      "captureError",
    ).mockImplementation(() => {});

    try {
      expect(await loadAuthContextForRootRedirect(queryClient)).toEqual({
        session: null,
        user: null,
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledWith(failure, {
        fingerprintKey: "loadAuthContext:failure",
        scope: { type: "handler", handlerId: "loadAuthContext:failure" },
      });
    } finally {
      query.mockRestore();
      captureError.mockRestore();
      queryClient.clear();
    }
  });

  test.each([loadAuthContext, loadAuthContextForRootRedirect])(
    "%p treats a successful no-session response as signed out",
    async (loadContext) => {
      const queryClient = new QueryClient();
      const query = spyOn(queryClient, "query").mockResolvedValue(null);
      const captureError = spyOn(
        getAnalytics(),
        "captureError",
      ).mockImplementation(() => {});

      try {
        expect(await loadContext(queryClient)).toEqual({
          session: null,
          user: null,
        });
        expect(query).toHaveBeenCalledTimes(1);
        expect(captureError).not.toHaveBeenCalled();
      } finally {
        query.mockRestore();
        captureError.mockRestore();
        queryClient.clear();
      }
    },
  );
});

describe("the signed-in frame's two-factor requirement read", () => {
  const authContext = {
    session: MEMBER_SESSION.session,
    user: MEMBER_SESSION.user,
  };
  const requirementKey = JSON.stringify(
    twoFactorRequirementKeys.of(
      MEMBER_SESSION.session.userId,
      MEMBER_SESSION.session.activeOrganizationId,
    ),
  );
  const statementKey = JSON.stringify(
    professionalUseOptions(MEMBER_SESSION.session.userId).queryKey,
  );
  const location = { hash: "", pathname: "/chat", searchStr: "" };

  test.each([
    "chosen",
    "same owner",
    "offline",
    "500",
    "changed twice",
    "ordinary cancellation",
    "no revert",
    "second 500",
  ])(
    "organization selection during the first statement read: %s",
    async (scenario) => {
      const online = onlineManager.isOnline();
      const key = professionalUseOptions(
        MEMBER_SESSION.session.userId,
      ).queryKey;
      const queryClient = new QueryClient();
      const uninstall = installSessionCacheGuard(queryClient, {
        isAuthFlowPage: () => false,
        reloadDocument: () => {
          expect.unreachable("Unexpected reload");
        },
        reloadDocumentAt: () => {
          expect.unreachable("Unexpected navigation");
        },
      });
      queryClient.setQueryData(sessionOptions.queryKey, {
        ...MEMBER_SESSION,
        session: { ...MEMBER_SESSION.session, activeOrganizationId: null },
      });
      const started = Promise.withResolvers<undefined>();
      const pending = Promise.withResolvers<Response>();
      const seen: string[] = [];
      const statement = {
        status: "accepted",
        statementVersion: "1",
        termsVersion: "1",
        acceptedAt: "2026-01-01T00:00:00.000Z",
      };
      const network = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async (input: Parameters<typeof globalThis.fetch>[0]) => {
            const { pathname } = new URL(
              input instanceof Request ? input.url : String(input),
            );
            seen.push(pathname);
            if (pathname === "/v1/me/professional-use") {
              started.resolve(undefined);
              return await pending.promise;
            }
            expect(pathname).toBe("/v1/me/two-factor-requirement");
            if (scenario === "second 500") {
              return Response.json({}, { status: 500 });
            }
            if (scenario === "changed twice") {
              queryClient.setQueryData(sessionOptions.queryKey, {
                ...MEMBER_SESSION,
                session: {
                  ...MEMBER_SESSION.session,
                  activeOrganizationId: "another",
                },
              });
            }
            return Response.json({
              status: "not_required",
              professionalUse: statement,
            });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      try {
        const guard = Result.tryPromise({
          try: async () =>
            await requireProfessionalUseForSignedInRoute({
              queryClient,
              location,
              entersSignedInFrame: true,
            }),
          catch: (error) => error,
        });
        await settledWithin(started.promise, {
          description: "the first statement read",
        });
        if (scenario === "offline") {
          onlineManager.setOnline(false);
        }
        const cancellation =
          scenario === "ordinary cancellation" ||
          scenario === "same owner" ||
          scenario === "no revert"
            ? queryClient.cancelQueries(
                { queryKey: key },
                {
                  silent: scenario !== "ordinary cancellation",
                  revert: scenario !== "no revert",
                },
              )
            : undefined;
        if (scenario !== "same owner" && scenario !== "500") {
          queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
        }
        await cancellation;
        pending.resolve(
          Response.json(
            { ...statement, statementVersion: "old" },
            { status: scenario === "500" ? 500 : 200 },
          ),
        );
        const result = await guard;
        if (scenario === "chosen") {
          expect(result).toEqual(Result.ok(authContext));
          expect(queryClient.getQueryData(key)).toMatchObject(statement);
        } else {
          expect(result.isErr()).toBe(true);
          if (result.isErr()) {
            if (scenario === "500" || scenario === "second 500") {
              expect(result.error).toMatchObject({ status: 500 });
            } else {
              expect(result.error).toBeInstanceOf(CancelledError);
            }
          }
          expect(queryClient.getQueryData(key)).toBeUndefined();
        }
        expect(seen).toEqual(
          scenario === "chosen" ||
            scenario === "changed twice" ||
            scenario === "second 500"
            ? ["/v1/me/professional-use", "/v1/me/two-factor-requirement"]
            : ["/v1/me/professional-use"],
        );
      } finally {
        onlineManager.setOnline(online);
        uninstall();
        network.mockRestore();
        queryClient.clear();
      }
    },
  );

  // The professional-use statement is held unanswered until the test says
  // so; a requirement read chained after it could not start meanwhile. Both
  // reads run through the real query client and answer from the API.
  const guardWithHeldStatement = (entersSignedInFrame: boolean) => {
    const queryClient = new QueryClient();
    const started: string[] = [];
    const statement = Promise.withResolvers<undefined>();
    const requirementStarted = Promise.withResolvers<undefined>();
    const preconnect = globalThis.fetch.preconnect;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : String(input),
          );
          if (pathname.endsWith("/me/two-factor-requirement")) {
            return Response.json({ status: "not_required" });
          }
          expect(pathname).toEndWith("/me/professional-use");
          return Response.json({
            status: "accepted",
            statementVersion: "1",
            termsVersion: "1",
            acceptedAt: "2026-01-01T00:00:00.000Z",
          });
        },
        { preconnect },
      ),
    );
    const read = queryClient.query.bind(queryClient);
    // Every read, the detached requirement prefetch included, settles before
    // the spies come off, so none can reach the real network.
    const reads: Promise<unknown>[] = [];
    const query = spyOn(queryClient, "query").mockImplementation(
      async (options) => {
        const key = JSON.stringify(options.queryKey);
        started.push(key);
        if (key === statementKey) {
          await statement.promise;
        }
        if (key === requirementKey) {
          requirementStarted.resolve(undefined);
        }
        const answer = read(options);
        reads.push(answer);
        return await answer;
      },
    );
    const guard = requireProfessionalUseForSignedInRoute({
      authContext,
      queryClient,
      location,
      entersSignedInFrame,
    });
    const finish = async () => {
      statement.resolve(undefined);
      try {
        await guard;
      } finally {
        await Promise.allSettled(reads);
        query.mockRestore();
        fetch.mockRestore();
        queryClient.clear();
      }
    };
    return { started, requirementStarted, finish };
  };

  test("reads the two-factor requirement first for the signed-in frame and falls back to professional-use only when absent", async () => {
    const { started, requirementStarted, finish } =
      guardWithHeldStatement(true);
    try {
      await settledWithin(requirementStarted.promise, {
        description: "the requirement read before falling back to statement",
      });
      expect(started).toContain(requirementKey);
    } finally {
      await finish();
    }
    expect(started).toContain(statementKey);
  });

  test("is not read for a page outside the signed-in frame", async () => {
    const { started, finish } = guardWithHeldStatement(false);
    await finish();
    expect(started).toContain(statementKey);
    expect(started).not.toContain(requirementKey);
  });
});
