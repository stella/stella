import { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { settledWithin } from "@stll/test-kit";

import { twoFactorRequirementKeys } from "@/lib/account/queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { professionalUseOptions, sessionOptions } from "@/lib/auth-queries";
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
  const session = {
    session: { userId: "user-1", activeOrganizationId: "organization-1" },
    user: { id: "user-1" },
  };
  const requirementKey = JSON.stringify(
    twoFactorRequirementKeys.of("user-1", "organization-1"),
  );
  const statementKey = JSON.stringify(
    professionalUseOptions("user-1").queryKey,
  );
  const location = { hash: "", pathname: "/chat", searchStr: "" };

  // The professional-use statement is held unanswered until the test says
  // so; a requirement read chained after it could not start meanwhile.
  const guardWithHeldStatement = (entersSignedInFrame: boolean) => {
    const queryClient = new QueryClient();
    const started: string[] = [];
    const statement = Promise.withResolvers<unknown>();
    const requirementStarted = Promise.withResolvers<undefined>();
    const query = spyOn(queryClient, "query").mockImplementation(
      async (options: { queryKey: readonly unknown[] }) => {
        const key = JSON.stringify(options.queryKey);
        started.push(key);
        if (key === JSON.stringify(sessionOptions.queryKey)) {
          return session;
        }
        if (key === statementKey) {
          return await statement.promise;
        }
        requirementStarted.resolve(undefined);
        return { status: "not_required" };
      },
    );
    const guard = requireProfessionalUseForSignedInRoute({
      queryClient,
      location,
      entersSignedInFrame,
    });
    const finish = async () => {
      statement.resolve({ status: "accepted" });
      await guard;
      query.mockRestore();
      queryClient.clear();
    };
    return { started, requirementStarted, finish };
  };

  test("starts beside the professional-use read for the signed-in frame", async () => {
    const { started, requirementStarted, finish } =
      guardWithHeldStatement(true);
    try {
      await settledWithin(requirementStarted.promise, {
        description: "the requirement read while the statement is held",
      });
      expect(started).toContain(statementKey);
      expect(started).toContain(requirementKey);
    } finally {
      await finish();
    }
  });

  test("is not read for a page outside the signed-in frame", async () => {
    const { started, finish } = guardWithHeldStatement(false);
    await finish();
    expect(started).toContain(statementKey);
    expect(started).not.toContain(requirementKey);
  });
});
