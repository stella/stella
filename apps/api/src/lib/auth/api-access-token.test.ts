import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { JWTPayload } from "jose";

import { MOBILE_SCOPES } from "@stll/api-contract/mobile-client";
import { assertProperty } from "@stll/property-testing";

import type { rootDb } from "@/api/db/root";
import {
  admitApiAccessTokenRoute,
  API_OAUTH_ROUTES,
  authenticateApiAccessToken,
  readAccessTokenBearer,
} from "@/api/lib/auth/api-access-token";
import { getApiOAuthResourceIdentifier } from "@/api/lib/oauth-resource-policy";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const admissionQuery = {
  from: () => admissionQuery,
  leftJoin: () => admissionQuery,
  where: () => admissionQuery,
  limit: async () => [],
};
const admissionOptions = {
  db: asTestRaw<Pick<typeof rootDb, "select">>({
    select: () => admissionQuery,
  }),
};

const NO_REVIEW_ACCOUNT = { organizationId: undefined };

/** Every call here injects its verifier, so the auth server is never read. */
const UNREAD_AUTH_SERVER = () =>
  panic("An injected verifier stands in for the auth server");

const USER_CLAIMS = {
  iat: 1_700_000_000,
  sub: "user-1",
  org_id: "org-1",
  member_id: "member-1",
  client_id:
    "https://api.example.test/v1/mcp/oauth/mobile-client-metadata.json",
  scope: "openid offline_access stella:read",
} satisfies JWTPayload;

/** A provider verifier that accepts any token and hands back `payload`. */
const verifierReturning =
  (payload: JWTPayload) =>
  async (_token: string | undefined, _options?: unknown): Promise<JWTPayload> =>
    await Promise.resolve(payload);

const authenticate = async (payload: JWTPayload) => {
  const result = await authenticateApiAccessToken("a.b.c", {
    reviewAccount: NO_REVIEW_ACCOUNT,
    authServer: UNREAD_AUTH_SERVER,
    admissionOptions,
    verifyToken: verifierReturning(payload),
  });
  return result.isOk() ? result.value : { refused: result.error.reason };
};

describe("which bearer takes the access-token path", () => {
  test("only a three-segment JWT, so a signed session token keeps the session path", () => {
    const bearer = (value: string) =>
      readAccessTokenBearer(new Headers({ authorization: value }));
    expect(bearer("Bearer aaa.bbb.ccc")).toBe("aaa.bbb.ccc");
    expect(bearer("bearer aaa.bbb.ccc")).toBe("aaa.bbb.ccc");
    expect(bearer("Bearer session-token.signature")).toBeUndefined();
    expect(bearer("Bearer stella_mk_abc")).toBeUndefined();
    expect(bearer("Basic aaa.bbb.ccc")).toBeUndefined();
    expect(readAccessTokenBearer(new Headers())).toBeUndefined();
  });
});

describe("API access token claims", () => {
  test("a user grant for an app opens the session it was issued under", async () => {
    expect(await authenticate(USER_CLAIMS)).toMatchObject({
      userId: "user-1",
      organizationId: "org-1",
      memberId: "member-1",
      clientId: USER_CLAIMS.client_id,
      scopes: ["openid", "offline_access", "stella:read"],
    });
  });

  test("is verified for the REST API audience and nothing else", async () => {
    let audience: unknown;
    await authenticateApiAccessToken("a.b.c", {
      reviewAccount: NO_REVIEW_ACCOUNT,
      authServer: UNREAD_AUTH_SERVER,
      admissionOptions,
      verifyToken: async (_token, options) => {
        audience = options.verifyOptions.audience;
        return await Promise.resolve(USER_CLAIMS);
      },
    });
    expect(audience).toBe(getApiOAuthResourceIdentifier());
  });

  test("a token without its membership, app or user is refused", async () => {
    for (const claim of [
      "member_id",
      "org_id",
      "sub",
      "client_id",
      "iat",
    ] as const) {
      const { [claim]: _dropped, ...claims } = USER_CLAIMS;
      expect(await authenticate(claims)).toEqual({ refused: "rejected" });
    }
  });

  test("agent-run and service-client credentials are refused", async () => {
    expect(
      await authenticate({ ...USER_CLAIMS, purpose: "agent-run", run_id: "r" }),
    ).toEqual({ refused: "rejected" });
    expect(
      await authenticate({ ...USER_CLAIMS, stella_principal: "service" }),
    ).toEqual({ refused: "rejected" });
  });

  test("a verifier outage is not reported as a bad token", async () => {
    const result = await authenticateApiAccessToken("a.b.c", {
      reviewAccount: NO_REVIEW_ACCOUNT,
      authServer: UNREAD_AUTH_SERVER,
      admissionOptions,
      verifyToken: async () => {
        throw new TypeError("JWKS fetch failed");
      },
    });
    expect(result.isErr() && result.error.reason).toBe("unavailable");
  });
});

describe("which routes an API access token opens", () => {
  test("a listed route with its scope is admitted", () => {
    for (const [key, entry] of Object.entries(API_OAUTH_ROUTES)) {
      const [method = "", route = ""] = key.split(" ");
      // A route bound to one app is asked for by that app's token.
      const client = "client" in entry ? entry.client : undefined;
      expect(
        admitApiAccessTokenRoute({
          client,
          method,
          route,
          scopes: [
            entry.scope,
            ...("alsoScope" in entry ? [entry.alsoScope] : []),
          ],
        }),
      ).toEqual({ admitted: true });
      expect(
        admitApiAccessTokenRoute({ client, method, route, scopes: [] }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
  });

  test("a read grant opens the task list but not the writes beside it", () => {
    const readOnly = ["stella:read", "stella:chat"];
    expect(
      admitApiAccessTokenRoute({
        method: "GET",
        route: "/v1/tasks",
        scopes: readOnly,
      }),
    ).toEqual({ admitted: true });
    for (const [method, route] of [
      ["PUT", "/v1/workspaces"],
      ["PUT", "/v1/tasks/:workspaceId"],
      ["PATCH", "/v1/tasks/:workspaceId"],
      ["DELETE", "/v1/tasks/:workspaceId/:taskId"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: readOnly }),
      ).toEqual({ admitted: false, reason: "scope" });
      expect(
        admitApiAccessTokenRoute({
          method,
          route,
          scopes: ["stella:matters_write"],
        }),
      ).toEqual({ admitted: true });
    }
  });

  test("a task is deleted at the tasks consent, never through the entity delete that reaches documents", () => {
    expect(
      admitApiAccessTokenRoute({
        method: "DELETE",
        route: "/v1/tasks/:workspaceId/:taskId",
        scopes: ["stella:documents_write"],
      }),
    ).toEqual({ admitted: false, reason: "scope" });
    expect(
      admitApiAccessTokenRoute({
        method: "DELETE",
        route: "/v1/entities/:workspaceId",
        scopes: ["stella:matters_write", "stella:documents_write"],
      }),
    ).toEqual({ admitted: false, reason: "route" });
  });

  test("the mobile app asks for every scope a listed route requires", () => {
    const routeScopes = new Set(
      Object.values(API_OAUTH_ROUTES).flatMap((entry) =>
        "alsoScope" in entry ? [entry.scope, entry.alsoScope] : [entry.scope],
      ),
    );
    expect(
      [...routeScopes].filter((scope) => !MOBILE_SCOPES.includes(scope)),
    ).toEqual([]);
  });

  test("the mobile app asks for no administrative consent", () => {
    expect(
      MOBILE_SCOPES.filter((scope) =>
        ["stella:admin_read", "stella:admin_write"].includes(scope),
      ),
    ).toEqual([]);
  });

  test("a new document version needs the documents write scope", () => {
    const route = "/v1/entities/:workspaceId/upload-version";
    expect(
      admitApiAccessTokenRoute({
        method: "POST",
        route,
        scopes: ["stella:read", "stella:matters_write"],
      }),
    ).toEqual({ admitted: false, reason: "scope" });
    expect(
      admitApiAccessTokenRoute({
        method: "POST",
        route,
        scopes: ["stella:documents_write"],
      }),
    ).toEqual({ admitted: true });
  });

  test("a new matter's client is created with the contacts scope, not the matters one", () => {
    const create = { method: "PUT", route: "/v1/contacts" } as const;
    expect(
      admitApiAccessTokenRoute({
        ...create,
        scopes: ["stella:read", "stella:matters_write"],
      }),
    ).toEqual({ admitted: false, reason: "scope" });
    expect(
      admitApiAccessTokenRoute({
        ...create,
        scopes: ["stella:contacts_write"],
      }),
    ).toEqual({ admitted: true });
    for (const route of [
      "/v1/contacts/search",
      "/v1/workspaces/member-candidates",
    ]) {
      expect(
        admitApiAccessTokenRoute({
          method: "GET",
          route,
          scopes: ["stella:read"],
        }),
      ).toEqual({ admitted: true });
    }
    // The rest of the address book stays closed: editing, deleting,
    // importing and exporting contacts.
    for (const [method, route] of [
      ["GET", "/v1/contacts"],
      ["DELETE", "/v1/contacts"],
      ["POST", "/v1/contacts/:contactId"],
      ["DELETE", "/v1/contacts/:contactId"],
      ["PUT", "/v1/contacts/import"],
      ["GET", "/v1/contacts/export"],
      ["POST", "/v1/contacts/selection/export"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({
          method,
          route,
          scopes: ["stella:read", "stella:contacts_write"],
        }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("a matter's settings and members change with the matters scope", () => {
    const admit = (method: string, route: string, scopes: string[]) =>
      admitApiAccessTokenRoute({ method, route, scopes });
    for (const route of [
      "/v1/workspaces/:workspaceId",
      "/v1/workspaces/:workspaceId/contacts",
    ]) {
      expect(admit("GET", route, ["stella:read"])).toEqual({
        admitted: true,
      });
    }
    for (const [method, route] of [
      ["POST", "/v1/workspaces/:workspaceId"],
      ["DELETE", "/v1/workspaces/:workspaceId"],
      ["POST", "/v1/workspaces/:workspaceId/archive"],
      ["POST", "/v1/workspaces/:workspaceId/unarchive"],
      ["POST", "/v1/workspaces/:workspaceId/duplicate"],
      ["PUT", "/v1/workspaces/:workspaceId/contacts"],
      ["DELETE", "/v1/workspaces/:workspaceId/contacts/:workspaceContactId"],
      // Who works on the matter is a matter edit, not an admin one.
      ["PUT", "/v1/workspaces/:workspaceId/members"],
      ["DELETE", "/v1/workspaces/:workspaceId/members/:userId"],
    ] as const) {
      expect(admit(method, route, ["stella:read"])).toEqual({
        admitted: false,
        reason: "scope",
      });
      expect(admit(method, route, ["stella:admin_write"])).toEqual({
        admitted: false,
        reason: "scope",
      });
      expect(admit(method, route, ["stella:matters_write"])).toEqual({
        admitted: true,
      });
    }
    // The matter's other settings stay closed: its correspondence address,
    // anonymization terms and workflow runs.
    for (const [method, route] of [
      ["POST", "/v1/workspaces/:workspaceId/correspondence/address"],
      ["PUT", "/v1/workspaces/:workspaceId/anonymization-terms"],
      ["POST", "/v1/workspaces/:workspaceId/workflow/start"],
    ] as const) {
      expect(
        admit(method, route, [
          "stella:read",
          "stella:matters_write",
          "stella:admin_write",
        ]),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("the caller's role and the matter-number convention open at the read scope, the organization's settings never", () => {
    for (const route of ["/v1/me/role", "/v1/workspaces/matter-numbering"]) {
      expect(
        admitApiAccessTokenRoute({
          method: "GET",
          route,
          scopes: ["stella:read"],
        }),
      ).toEqual({ admitted: true });
    }
    for (const [method, route] of [
      ["GET", "/v1/organization-settings"],
      ["POST", "/v1/organization-settings"],
      ["POST", "/v1/organization-settings/preview"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({
          method,
          route,
          scopes: ["stella:read", "stella:admin_read", "stella:admin_write"],
        }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("an upload opens at its domain scope, its folder steps never", () => {
    for (const route of [
      "/v1/uploads/:workspaceId/presign",
      "/v1/uploads/:workspaceId/:uploadId/finalize",
      "/v1/uploads/:workspaceId/:uploadId/abort",
    ]) {
      expect(
        admitApiAccessTokenRoute({
          method: "POST",
          route,
          scopes: ["stella:read", "stella:documents_write"],
        }),
      ).toEqual({ admitted: false, reason: "scope" });
      expect(
        admitApiAccessTokenRoute({
          method: "POST",
          route,
          scopes: ["stella:matters_write"],
        }),
      ).toEqual({ admitted: true });
    }
    for (const route of [
      "/v1/uploads/:workspaceId/entity-create/preflight",
      "/v1/uploads/:workspaceId/entity-create/tree",
    ]) {
      expect(
        admitApiAccessTokenRoute({
          method: "POST",
          route,
          scopes: ["stella:matters_write", "stella:documents_write"],
        }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("the app registers and unregisters its push device with the read grant alone", () => {
    for (const [method, route] of [
      ["PUT", "/v1/me/push-devices"],
      ["DELETE", "/v1/me/push-devices/:token"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: ["stella:read"] }),
      ).toEqual({ admitted: true });
      expect(
        admitApiAccessTokenRoute({
          method,
          route,
          scopes: ["stella:chat", "stella:matters_write"],
        }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
    // Only the routes the app uses: listing devices stays closed.
    expect(
      admitApiAccessTokenRoute({
        method: "GET",
        route: "/v1/me/push-devices",
        scopes: ["stella:read"],
      }),
    ).toEqual({ admitted: false, reason: "route" });
  });

  test("a file attached to a chat message goes up with it, at the chat scope only", () => {
    const send = { method: "POST", route: "/v1/chat" } as const;
    expect(
      admitApiAccessTokenRoute({ ...send, scopes: MOBILE_SCOPES }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...send,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
    // Every chat route a token opens. Deleting or renaming a chat, rewriting a
    // queued message and the organization's chat settings stay closed.
    expect(
      Object.keys(API_OAUTH_ROUTES).filter((key) => key.includes(" /v1/chat")),
    ).toEqual([
      "GET /v1/chat/threads",
      "PATCH /v1/chat/threads/:threadId/read-state",
      "PATCH /v1/chat/threads/:threadId/pin-state",
      "GET /v1/chat/threads/:threadId/messages",
      "GET /v1/chat/threads/:threadId/messages/older",
      "GET /v1/chat/threads/:threadId/local-run-steps/:callId/content",
      "GET /v1/chat/threads/:threadId/waiting-calls/:toolCallId/input",
      "POST /v1/chat",
      "GET /v1/chat/threads/:threadId/background-tasks",
      "POST /v1/chat/threads/:threadId/background-tasks/stop",
      "GET /v1/chat/threads/:threadId/turns/:turnId/resume",
      "GET /v1/chat/threads/:threadId/turns/:turnId/join",
      "POST /v1/chat/threads/:threadId/turns/:turnId/cancel",
      "POST /v1/chat/threads/:threadId/turns/:turnId/steer",
      "POST /v1/chat/threads/:threadId/turns/:turnId/requests/:requestId/answer",
      "GET /v1/chat/threads/:threadId/messages/:messageId/local-files/undo",
      "POST /v1/chat/threads/:threadId/messages/:messageId/local-files/undo",
      "POST /v1/chat/threads/:threadId/shares/messages/:messageId/comments",
      "GET /v1/chat/threads/:threadId/shares",
      "POST /v1/chat/threads/:threadId/shares",
      "PATCH /v1/chat/threads/:threadId/shares/members/:userId",
      "DELETE /v1/chat/threads/:threadId/shares/members/:userId",
      "PUT /v1/chat/threads/:threadId/shares/matter",
      "DELETE /v1/chat/threads/:threadId/shares/matter",
      "DELETE /v1/chat/threads/:threadId/shares/me",
      "POST /v1/chat/threads/:threadId/fork",
      "GET /v1/chat/threads/:threadId/queue",
      "POST /v1/chat/threads/:threadId/queue",
      "PUT /v1/chat/threads/:threadId/queue/hold",
      "DELETE /v1/chat/threads/:threadId/queue/hold",
      "GET /v1/chat/threads/:threadId/queue/:messageId",
      "DELETE /v1/chat/threads/:threadId/queue/:messageId",
      "POST /v1/chat/threads/:threadId/queue/:messageId/move",
      "POST /v1/chat/threads/:threadId/queue/:messageId/send-now",
      "GET /v1/chat/threads/:threadId/limit-reminder",
      "PUT /v1/chat/threads/:threadId/limit-reminder",
      "DELETE /v1/chat/threads/:threadId/limit-reminder",
      "GET /v1/chat/threads/:threadId/file-documents",
      "POST /v1/chat/threads/:threadId/files/:fileId/document",
      "GET /v1/chat/local-runners",
      "GET /v1/chat/threads/:threadId/people",
      "GET /v1/chat/threads/:threadId/comments",
      "POST /v1/chat/threads/:threadId/messages/:messageId/comments",
      "PATCH /v1/chat/threads/:threadId/comments/:commentId",
      "DELETE /v1/chat/threads/:threadId/comments/:commentId",
      "GET /v1/chat/runs/active",
      "POST /v1/chat/tool-grants",
    ]);
  });

  test("a chat's background work is read and stopped by the phone app's token alone", () => {
    for (const [method, route] of [
      ["GET", "/v1/chat/threads/:threadId/background-tasks"],
      ["POST", "/v1/chat/threads/:threadId/background-tasks/stop"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({
          method,
          route,
          client: "mobile",
          scopes: MOBILE_SCOPES,
        }),
      ).toEqual({ admitted: true });
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: ["stella:chat"] }),
      ).toEqual({ admitted: false, reason: "client" });
      expect(
        admitApiAccessTokenRoute({
          method,
          route,
          client: "mobile",
          scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
        }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
  });

  test("what a waiting call will send opens for the phone app's token alone", () => {
    const input = {
      method: "GET",
      route: "/v1/chat/threads/:threadId/waiting-calls/:toolCallId/input",
    } as const;
    expect(
      admitApiAccessTokenRoute({
        ...input,
        client: "mobile",
        scopes: MOBILE_SCOPES,
      }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({ ...input, scopes: ["stella:chat"] }),
    ).toEqual({ admitted: false, reason: "client" });
    expect(
      admitApiAccessTokenRoute({
        ...input,
        client: "mobile",
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
  });

  test("undoing a computer's file changes opens for the phone app's token alone", () => {
    for (const method of ["GET", "POST"]) {
      const undo = {
        method,
        route:
          "/v1/chat/threads/:threadId/messages/:messageId/local-files/undo",
      } as const;
      expect(
        admitApiAccessTokenRoute({
          ...undo,
          client: "mobile",
          scopes: MOBILE_SCOPES,
        }),
      ).toEqual({ admitted: true });
      // Another app holding the chat scope, such as the Outlook add-in.
      expect(
        admitApiAccessTokenRoute({ ...undo, scopes: ["stella:chat"] }),
      ).toEqual({ admitted: false, reason: "client" });
      expect(
        admitApiAccessTokenRoute({
          ...undo,
          client: "mobile",
          scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
        }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
    // A route bound to no app opens for any token with its scope.
    expect(
      admitApiAccessTokenRoute({
        method: "POST",
        route: "/v1/chat",
        scopes: ["stella:chat"],
      }),
    ).toEqual({ admitted: true });
  });

  test("saving a part of a file needs the read grant beside the write one", () => {
    const save = {
      client: "mobile",
      method: "POST",
      route: "/v1/files/:workspaceId/part/:fieldId/save",
    } as const;
    for (const scopes of [["stella:documents_write"], ["stella:read"]]) {
      expect(admitApiAccessTokenRoute({ ...save, scopes })).toEqual({
        admitted: false,
        reason: "scope",
      });
    }
    expect(
      admitApiAccessTokenRoute({
        ...save,
        scopes: ["stella:documents_write", "stella:read"],
      }),
    ).toEqual({ admitted: true });
  });

  test("approving a computer's folder stays closed beside the list of computers", () => {
    expect(
      admitApiAccessTokenRoute({
        client: "mobile",
        method: "PUT",
        route: "/v1/chat/local-runners/:desktopId/folders/:linkId/approval",
        scopes: MOBILE_SCOPES,
      }),
    ).toEqual({ admitted: false, reason: "route" });
  });

  test("notification preferences open for the phone app's token alone", () => {
    for (const method of ["GET", "PATCH"]) {
      const preferences = {
        method,
        route: "/v1/me/notification-preferences",
      } as const;
      expect(
        admitApiAccessTokenRoute({
          ...preferences,
          client: "mobile",
          scopes: MOBILE_SCOPES,
        }),
      ).toEqual({ admitted: true });
      // Any other app's token, even one holding every scope the phone has.
      expect(
        admitApiAccessTokenRoute({ ...preferences, scopes: MOBILE_SCOPES }),
      ).toEqual({ admitted: false, reason: "client" });
    }
  });

  test("whether the member's computer writes law suggestions opens for the phone app's token alone", () => {
    for (const [method, route] of [
      ["GET", "/v1/organization-settings/my-law-suggestions"],
      ["POST", "/v1/organization-settings/my-law-suggestions"],
      ["POST", "/v1/organization-settings/my-law-suggestions/stop"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({
          client: "mobile",
          method,
          route,
          scopes: MOBILE_SCOPES,
        }),
      ).toEqual({ admitted: true });
      // Any other app's token, even one holding every scope the phone has.
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: MOBILE_SCOPES }),
      ).toEqual({ admitted: false, reason: "client" });
    }
  });

  test("answering what the member's computer asks opens for the phone app's token alone", () => {
    const answer = {
      method: "POST",
      route:
        "/v1/chat/threads/:threadId/turns/:turnId/requests/:requestId/answer",
    } as const;
    expect(
      admitApiAccessTokenRoute({
        ...answer,
        client: "mobile",
        scopes: MOBILE_SCOPES,
      }),
    ).toEqual({ admitted: true });
    // Another app holding the chat scope, such as the Outlook add-in.
    expect(
      admitApiAccessTokenRoute({ ...answer, scopes: ["stella:chat"] }),
    ).toEqual({ admitted: false, reason: "client" });
  });

  test("a coding agent's step content, a chat file and its thumbnail open at the chat scope only", () => {
    for (const route of [
      "/v1/chat/threads/:threadId/local-run-steps/:callId/content",
      "/v1/user-files/:fileId/content",
      "/v1/user-files/:fileId/thumbnail",
    ]) {
      expect(
        admitApiAccessTokenRoute({
          method: "GET",
          route,
          scopes: MOBILE_SCOPES,
        }),
      ).toEqual({ admitted: true });
      expect(
        admitApiAccessTokenRoute({
          method: "GET",
          route,
          scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
        }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
    // A chat file's rendered preview stays with signed-in browsers.
    expect(
      admitApiAccessTokenRoute({
        method: "GET",
        route: "/v1/user-files/:fileId/visual",
        scopes: MOBILE_SCOPES,
      }),
    ).toEqual({ admitted: false, reason: "route" });
  });

  test("a standing approval given in a conversation is stored at the chat scope", () => {
    const grant = { method: "POST", route: "/v1/chat/tool-grants" } as const;
    expect(
      admitApiAccessTokenRoute({ ...grant, scopes: ["stella:chat"] }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...grant,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
    // Listing and removing grants stay with signed-in browsers.
    for (const [method, route] of [
      ["GET", "/v1/chat/tool-grants"],
      ["DELETE", "/v1/chat/tool-grants/:grantId"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: MOBILE_SCOPES }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("the chats list's active runs open at the chat scope", () => {
    const runs = { method: "GET", route: "/v1/chat/runs/active" } as const;
    expect(
      admitApiAccessTokenRoute({ ...runs, scopes: ["stella:chat"] }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...runs,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
  });

  test("the reader's read and pin marks on a chat open at the chat scope", () => {
    for (const route of [
      "/v1/chat/threads/:threadId/read-state",
      "/v1/chat/threads/:threadId/pin-state",
    ] as const) {
      expect(
        admitApiAccessTokenRoute({
          method: "PATCH",
          route,
          scopes: ["stella:chat"],
        }),
      ).toEqual({ admitted: true });
      expect(
        admitApiAccessTokenRoute({
          method: "PATCH",
          route,
          scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:chat"),
        }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
  });

  test("the person's event stream opens at the read scope, announcing never", () => {
    const events = {
      method: "GET",
      route: "/v1/notifications/events",
    } as const;
    expect(
      admitApiAccessTokenRoute({ ...events, scopes: ["stella:read"] }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...events,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:read"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
    for (const [method, route] of [
      ["POST", "/v1/notifications/announcements"],
      ["GET", "/workspaces/:workspaceId/events"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: MOBILE_SCOPES }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("the person's notifications open to the mobile app alone", () => {
    for (const [method, route, scope] of [
      ["GET", "/v1/notifications", "stella:read"],
      [
        "PATCH",
        "/v1/notifications/:notificationId/read",
        "stella:matters_write",
      ],
      ["POST", "/v1/notifications/read-all", "stella:matters_write"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({
          client: "mobile",
          method,
          route,
          scopes: [scope],
        }),
      ).toEqual({ admitted: true });
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: MOBILE_SCOPES }),
      ).toEqual({ admitted: false, reason: "client" });
    }
  });

  test("saving a chat's file to a matter needs the chat and the documents scope", () => {
    const save = {
      client: "mobile",
      method: "POST",
      route: "/v1/chat/threads/:threadId/files/:fileId/document",
    } as const;
    for (const missing of ["stella:chat", "stella:documents_write"]) {
      expect(
        admitApiAccessTokenRoute({
          ...save,
          scopes: MOBILE_SCOPES.filter((scope) => scope !== missing),
        }),
      ).toEqual({ admitted: false, reason: "scope" });
    }
    expect(
      admitApiAccessTokenRoute({
        ...save,
        scopes: ["stella:chat", "stella:documents_write"],
      }),
    ).toEqual({ admitted: true });
  });

  test("search results open at the read scope", () => {
    const search = { method: "POST", route: "/v1/search" } as const;
    expect(
      admitApiAccessTokenRoute({ ...search, scopes: ["stella:read"] }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...search,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:read"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
  });

  test("search filter values open at the read scope", () => {
    const facets = { method: "POST", route: "/v1/search/facets" } as const;
    expect(
      admitApiAccessTokenRoute({ ...facets, scopes: ["stella:read"] }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...facets,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:read"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
  });

  test("the caller's recent searches open at the read scope", () => {
    const history = { method: "GET", route: "/v1/search-history" } as const;
    expect(
      admitApiAccessTokenRoute({ ...history, scopes: ["stella:read"] }),
    ).toEqual({ admitted: true });
    expect(
      admitApiAccessTokenRoute({
        ...history,
        scopes: MOBILE_SCOPES.filter((scope) => scope !== "stella:read"),
      }),
    ).toEqual({ admitted: false, reason: "scope" });
  });

  test("the other search routes stay closed", () => {
    for (const [method, route] of [
      ["POST", "/v1/search/preview"],
      ["POST", "/v1/search/refine"],
      ["POST", "/v1/search/summary"],
      ["POST", "/v1/search/summary/chat"],
      ["GET", "/v1/saved-searches"],
      ["POST", "/v1/saved-searches"],
      ["PATCH", "/v1/saved-searches/:savedSearchId"],
      ["DELETE", "/v1/saved-searches/:savedSearchId"],
      ["POST", "/v1/search-history"],
      ["DELETE", "/v1/search-history"],
      ["DELETE", "/v1/search-history/:entryId"],
      ["GET", "/v1/search-history/import-clock"],
      ["POST", "/v1/search-history/import"],
    ] as const) {
      expect(
        admitApiAccessTokenRoute({ method, route, scopes: MOBILE_SCOPES }),
      ).toEqual({ admitted: false, reason: "route" });
    }
  });

  test("a request no route matched is refused", () => {
    expect(
      admitApiAccessTokenRoute({
        method: "GET",
        route: undefined,
        scopes: ["stella:read"],
      }),
    ).toEqual({ admitted: false, reason: "route" });
  });

  test("every unlisted route is refused whatever the token carries", async () => {
    const listed = new Set(Object.keys(API_OAUTH_ROUTES));
    await assertProperty(
      "every unlisted route is refused whatever the token carries",
      fc.property(
        fc.constantFrom("GET", "POST", "PUT", "PATCH", "DELETE", "ALL"),
        fc.oneof(
          fc.webPath(),
          fc.constantFrom(
            "/v1/workspaces/",
            "/v1/workspaces/:workspaceId",
            "/v1/tasks/",
            "/v1/tasks/:workspaceId",
            "/v1/tasks/:workspaceId/:taskId",
            "/v1/time-timers/admin",
            "/v1/time-timers/admin/:id/stop",
            "/v1/entities/:workspaceId/upload",
            "/v1/entities/:workspaceId/folio-collab-rooms/publish-version",
            "/v1/files/:workspaceId/stamped/:fieldId",
            "/v1/uploads/:workspaceId/entity-create/preflight",
            "/v1/uploads/:workspaceId/entity-create/tree",
            "/v1/properties/:workspaceId/property/:propertyId",
            "/v1/me/oauth-connections/:consentId",
            "/v1/contacts",
          ),
        ),
        fc.array(
          fc.constantFrom(
            "stella:read",
            "stella:matters_write",
            "stella:billing_write",
            "stella:documents_write",
            "stella:admin_write",
            "openid",
          ),
        ),
        (method, route, scopes) => {
          fc.pre(!listed.has(`${method} ${route}`));
          expect(admitApiAccessTokenRoute({ method, route, scopes })).toEqual({
            admitted: false,
            reason: "route",
          });
        },
      ),
    );
  });
});
