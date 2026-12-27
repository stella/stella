import { describe, expect, test } from "bun:test";

import { CHAT_THREAD_SCOPE_MISMATCH_CODE } from "@stll/api-contract/chat-thread-scope";
import { rejectionOf } from "@stll/property-testing/rejection";

import { APIError } from "@/lib/errors/api";

import { readThreadScopeRedirect } from "./-thread-scope-redirect";
import { loadThreadOrRedirect } from "./-thread-scope-redirect-boundary";

const LINKED = { commentId: "comment-789", threadId: "thread-456" };

describe("global chat thread scope redirect", () => {
  test("targets the matter-scoped chat route from the typed API error", () => {
    const target = readThreadScopeRedirect(
      new APIError({
        status: 400,
        code: CHAT_THREAD_SCOPE_MISMATCH_CODE,
        details: { workspaceId: "matter-123" },
        message: "Chat thread scope does not match request",
      }),
      LINKED,
    );

    expect(target).toEqual({
      to: "/chat/workspaces/$workspaceId/$threadId",
      params: { workspaceId: "matter-123", threadId: "thread-456" },
      search: { comment: "comment-789" },
    });
  });

  test("does not redirect untyped failures", async () => {
    const notFound = new APIError({
      status: 404,
      message: "Chat thread not found",
    });

    expect(readThreadScopeRedirect(notFound, LINKED)).toBeNull();
    const rejection = await rejectionOf(
      loadThreadOrRedirect(async () => {
        throw notFound;
      }, LINKED),
    );
    expect(rejection).toBe(notFound);
  });

  test("raises the router redirect when the thread load fails with a scope mismatch", async () => {
    const mismatch = new APIError({
      status: 400,
      code: CHAT_THREAD_SCOPE_MISMATCH_CODE,
      details: { workspaceId: "matter-123" },
      message: "Chat thread scope does not match request",
    });
    const rejection = await rejectionOf(
      loadThreadOrRedirect(async () => {
        throw mismatch;
      }, LINKED),
    );
    expect(rejection).toEqual(
      expect.objectContaining({
        status: 307,
        options: expect.objectContaining({
          search: { comment: "comment-789" },
        }),
      }),
    );
  });

  test("resolves when the thread loads", async () => {
    const outcome = await Promise.allSettled([
      loadThreadOrRedirect(async () => "loaded", LINKED),
    ]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "resolved" : "rejected",
    );
    expect(outcome).toBe("resolved");
  });
});
