import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import mcpOAuthCallback, {
  buildCallbackRedirectUrl,
} from "@/api/handlers/mcp-connectors/oauth-callback";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  getRequestId,
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type {
  RecordingAnalytics,
  RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

describe("buildCallbackRedirectUrl", () => {
  test("encodes a connected slug onto the SPA terminal route", () => {
    const url = buildCallbackRedirectUrl("https://my.stll.app", {
      status: "connected",
      slug: "linear",
    });

    expect(url).toBe(
      "https://my.stll.app/mcp/oauth-callback?status=connected&slug=linear",
    );
  });

  test("encodes an error reason onto the SPA terminal route", () => {
    const url = buildCallbackRedirectUrl("https://my.stll.app", {
      status: "error",
      reason: "expired-state",
    });

    expect(url).toBe(
      "https://my.stll.app/mcp/oauth-callback?status=error&reason=expired-state",
    );
  });

  test("names the connector on a failure once the state identified it", () => {
    const url = buildCallbackRedirectUrl("https://my.stll.app", {
      status: "error",
      reason: "token-exchange",
      slug: "linear",
    });

    expect(url).toBe(
      "https://my.stll.app/mcp/oauth-callback?status=error&reason=token-exchange&slug=linear",
    );
  });

  test("percent-encodes slugs that contain whitespace", () => {
    const url = buildCallbackRedirectUrl("https://example.test/", {
      status: "connected",
      slug: "with space",
    });

    expect(url).toBe(
      "https://example.test/mcp/oauth-callback?status=connected&slug=with+space",
    );
  });
});

type CallbackCtx = Parameters<typeof mcpOAuthCallback.handler>[0];

const reasonOf = (result: unknown): string | null => {
  if (!(result instanceof Response)) {
    throw new TypeError(
      `expected a 302 Response, got ${JSON.stringify(result)}`,
    );
  }
  expect(result.status).toBe(302);
  const location = result.headers.get("Location");
  expect(location).not.toBeNull();
  return new URL(location ?? "").searchParams.get("reason");
};

// A failed read surfaces as Result.err, not a thrown exception. The callback
// must still redirect (never a raw JSON error body) so the popup can close
// itself instead of showing an API error page.
const failingLookupContext = (
  error: unknown,
  request: Request = new Request("https://api.test/mcp/oauth/callback"),
): CallbackCtx =>
  asTestRaw<CallbackCtx>({
    route: "/v1/mcp/oauth/callback" satisfies ApiRoutePath,
    query: { code: "auth-code", state: "state-token" },
    request,
    safeDb: asTestRaw<CallbackCtx["safeDb"]>(async () => Result.err(error)),
    scopedDb: scopedDbDouble(async () => undefined),
    session: { activeOrganizationId: toSafeId<"organization">("org_a") },
    user: { id: toSafeId<"user">("user_a") },
    memberRole: sessionMemberRole("owner"),
    recordAuditEvent: async () => {},
  });

describe("mcpOAuthCallback failure reporting", () => {
  let analytics: RecordingAnalytics;
  let logs: RecordingLogger;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    logs = installRecordingLogger();
  });

  afterEach(() => {
    analytics.restore();
    logs.restore();
  });

  const failureRecords = () =>
    logs.records.filter((record) => record.message === "oauth_callback.failed");

  test("reports a server-side handler error and keeps the invalid-secret redirect", async () => {
    const result = await mcpOAuthCallback.handler(
      failingLookupContext(
        new HandlerError({
          status: 500,
          message: "Stored MCP secret envelope is invalid",
        }),
      ),
    );

    expect(reasonOf(result)).toBe("invalid-secret");
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      { "error.class": "HandlerError", operation: "mcp_oauth_callback" },
    ]);
  });

  test("does not report a client-side handler error", async () => {
    const result = await mcpOAuthCallback.handler(
      failingLookupContext(
        new HandlerError({ status: 403, message: "Not allowed" }),
      ),
    );

    expect(reasonOf(result)).toBe("invalid-secret");
    expect(analytics.exceptions()).toEqual([]);
  });

  test("logs the failure with the request id", async () => {
    await runWithRequestIdScope(async () => {
      openRequestContext();
      await mcpOAuthCallback.handler(
        failingLookupContext(
          new HandlerError({ status: 500, message: "db down" }),
        ),
      );

      expect(failureRecords().map((record) => record.attributes)).toMatchObject(
        [{ "request.id": getRequestId(), operation: "mcp_oauth_callback" }],
      );
    });
  });

  test("logs a transient network failure as a warning without reporting it", async () => {
    const reset = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    });
    const result = await mcpOAuthCallback.handler(
      failingLookupContext(
        new DatabaseError({ message: "connection reset", cause: reset }),
      ),
    );

    expect(reasonOf(result)).toBe("unexpected");
    expect(failureRecords().map((record) => record.severityText)).toEqual([
      "WARN",
    ]);
    expect(analytics.exceptions()).toEqual([]);
  });
});
