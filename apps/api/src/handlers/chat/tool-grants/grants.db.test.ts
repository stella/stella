import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  chatThreads,
  chatToolGrants,
  MCP_CONNECTION_WRITE_POLICY,
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpUserConnections,
  organizationSettings,
} from "@/api/db/schema";
import { chatRoute } from "@/api/handlers/chat/routes";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real Better Auth sessions and PGlite queries run in-process.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const unique = () => Bun.randomUUIDv7().replaceAll("-", "");

describe("chatRoute mounted tool-grants persistence and concurrency", () => {
  test("deduplicates concurrent grant creation, enforces ownership, and audits once", async () => {
    const ownerA = await createHumanSession({
      email: `horak-owner-${unique()}@stella.dev`,
      orgName: `Horák & Partners ${unique()}`,
      orgSlugPrefix: "horak-partners",
    });
    const ownerB = await createHumanSession({
      email: `dvorak-owner-${unique()}@stella.dev`,
      orgName: `Dvořák Legal ${unique()}`,
      orgSlugPrefix: "dvorak-legal",
    });

    const orgAId = toSafeId<"organization">(ownerA.organizationId);
    const userAId = toSafeId<"user">(ownerA.userId);
    const threadId = createSafeId<"chatThread">();

    await db.insert(chatThreads).values({
      id: threadId,
      organizationId: orgAId,
      userId: userAId,
      title: "Commercial Contract Review",
    });

    await using api = serveRoutesForTest(chatRoute);
    const createPayload = JSON.stringify({
      scope: "conversation",
      threadId,
      toolName: "fetch_url",
    });

    const postGrant = async (cookie?: string) =>
      await api.fetch(
        new Request("http://localhost/chat/tool-grants", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
            ...(cookie === undefined ? {} : { cookie }),
          },
          body: createPayload,
        }),
      );

    // 1. Unauthenticated caller is rejected.
    expect((await postGrant()).status).toBe(401);

    // 2. Cross-tenant caller cannot create a grant on another organization's thread.
    expect((await postGrant(ownerB.cookieHeader)).status).toBe(404);

    // 3. Concurrent duplicate creation stores exactly one grant and one creation audit.
    const [first, second] = await Promise.all([
      postGrant(ownerA.cookieHeader),
      postGrant(ownerA.cookieHeader),
    ]);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(second.status, await second.clone().text()).toBe(200);

    const persistedGrants = await db
      .select({
        id: chatToolGrants.id,
        toolName: chatToolGrants.toolName,
        scope: chatToolGrants.scope,
      })
      .from(chatToolGrants)
      .where(
        and(
          eq(chatToolGrants.organizationId, orgAId),
          eq(chatToolGrants.userId, userAId),
          eq(chatToolGrants.chatThreadId, threadId),
        ),
      );
    expect(persistedGrants).toHaveLength(1);
    const grantId =
      persistedGrants[0]?.id ?? panic("Expected persisted chat tool grant");

    const creationAudits = await db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, orgAId),
          eq(auditLogs.action, AUDIT_ACTION.CREATE),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CHAT_TOOL_GRANT),
        ),
      );
    expect(creationAudits).toHaveLength(1);

    // 4. Listing returns the grant only to the owning user.
    const listA = await api.fetch(
      new Request(`http://localhost/chat/tool-grants?threadId=${threadId}`, {
        headers: {
          cookie: ownerA.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );
    expect(listA.status).toBe(200);
    const listAPayload: unknown = await listA.json();
    expect(listAPayload).toEqual(
      expect.objectContaining({
        grants: expect.arrayContaining([
          expect.objectContaining({ id: grantId, toolName: "fetch_url" }),
        ]),
      }),
    );

    const listB = await api.fetch(
      new Request(`http://localhost/chat/tool-grants?threadId=${threadId}`, {
        headers: {
          cookie: ownerB.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );
    expect(listB.status).toBe(200);
    expect(await listB.json()).toEqual({ grants: [] });

    // Without a conversation, only the reader's own approvals for every chat.
    const connectorId = createSafeId<"mcpConnector">();
    await db.insert(mcpConnectors).values({
      id: connectorId,
      organizationId: orgAId,
      slug: "example-notes",
      displayName: "Example Notes",
      description: "Notes",
      url: "https://notes.example.test/mcp",
      authType: "none",
    });
    const everyChat = { organizationId: orgAId, scope: "always" } as const;
    await db.insert(chatToolGrants).values([
      { ...everyChat, userId: userAId, toolName: "web_search" },
      { ...everyChat, userId: userAId, mcpConnectorId: connectorId },
      // Another person's approval in the same organization.
      {
        ...everyChat,
        userId: toSafeId<"user">(ownerB.userId),
        toolName: "create_matter_document",
      },
    ]);
    const listEveryChat = async (cookie: string) => {
      const response = await api.fetch(
        new Request("http://localhost/chat/tool-grants", {
          headers: { cookie, origin: "http://localhost:3000" },
        }),
      );
      expect(response.status).toBe(200);
      return await response.json();
    };
    const listed = v.parse(
      v.object({
        grants: v.array(
          v.object({
            scope: v.string(),
            toolName: v.nullable(v.string()),
            mcpConnectorName: v.nullable(v.string()),
          }),
        ),
      }),
      await listEveryChat(ownerA.cookieHeader),
    );
    expect(listed.grants).toHaveLength(2);
    expect(listed.grants).toEqual(
      expect.arrayContaining([
        { scope: "always", toolName: "web_search", mcpConnectorName: null },
        { scope: "always", toolName: null, mcpConnectorName: "Example Notes" },
      ]),
    );
    expect(await listEveryChat(ownerB.cookieHeader)).toEqual({ grants: [] });

    // What a service's approval covers follows the reader's own connection.
    const coversNow = async () =>
      v
        .parse(
          v.object({
            grants: v.array(
              v.object({
                mcpConnectorId: v.nullable(v.string()),
                mcpConnectorCovers: v.nullable(v.string()),
              }),
            ),
          }),
          await listEveryChat(ownerA.cookieHeader),
        )
        .grants.map((row) => row.mcpConnectorId && row.mcpConnectorCovers)
        .filter((covers) => covers !== null);
    const connection = {
      organizationId: orgAId,
      connectorId,
      status: "connected",
    } as const;
    await db.insert(mcpUserConnections).values({
      ...connection,
      userId: toSafeId<"user">(ownerB.userId),
      writePolicy: MCP_CONNECTION_WRITE_POLICY.allowWrites,
    });
    expect(await coversNow()).toEqual([]);
    await db.insert(mcpUserConnections).values({
      ...connection,
      userId: userAId,
      writePolicy: MCP_CONNECTION_WRITE_POLICY.askBeforeWriting,
    });
    for (const [writePolicy, covers] of [
      [MCP_CONNECTION_WRITE_POLICY.askBeforeWriting, "reading"],
      [MCP_CONNECTION_WRITE_POLICY.allowWrites, "everything"],
      [MCP_CONNECTION_WRITE_POLICY.readOnly, "reading"],
    ] as const) {
      await db
        .update(mcpUserConnections)
        .set({ writePolicy })
        .where(eq(mcpUserConnections.userId, userAId));
      expect(await coversNow()).toEqual([covers]);
    }

    // What the organization turned off, or holds for approval, says so.
    await db.insert(chatToolGrants).values([
      { ...everyChat, userId: userAId, toolName: "calendar_free_busy" },
      { ...everyChat, userId: userAId, toolName: "add_comment" },
      { ...everyChat, userId: userAId, toolName: "step_taken_out" },
    ]);
    const offNow = async () =>
      new Set(
        v
          .parse(
            v.object({
              grants: v.array(
                v.object({
                  toolName: v.nullable(v.string()),
                  mcpConnectorName: v.nullable(v.string()),
                  offByOrganization: v.boolean(),
                }),
              ),
            }),
            await listEveryChat(ownerA.cookieHeader),
          )
          .grants.flatMap((row) =>
            row.offByOrganization ? [row.toolName ?? row.mcpConnectorName] : [],
          ),
      );
    // Calendar reading needs the organization's own opt-in.
    expect(await offNow()).toEqual(new Set(["calendar_free_busy"]));
    const setSettings = async (
      values: Partial<typeof organizationSettings.$inferInsert>,
    ) =>
      await db
        .insert(organizationSettings)
        .values({
          id: createSafeId<"organizationSettings">(),
          organizationId: orgAId,
          ...values,
        })
        .onConflictDoUpdate({
          target: organizationSettings.organizationId,
          set: values,
        });
    await setSettings({ microsoft365CalendarReadEnabled: true });
    expect(await offNow()).toEqual(new Set());
    await setSettings({ nativeToolOverrides: { "web-search": false } });
    await db
      .insert(mcpConnectorAuthorizationReviews)
      .values({ organizationId: orgAId, connectorId });
    expect(await offNow()).toEqual(new Set(["Example Notes", "web_search"]));
    // A conversation's list does not look it up.
    const inThread = await api.fetch(
      new Request(`http://localhost/chat/tool-grants?threadId=${threadId}`, {
        headers: {
          cookie: ownerA.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );
    const { grants: threadGrants } = v.parse(
      v.object({ grants: v.array(v.object({ offByOrganization: v.null() })) }),
      await inThread.json(),
    );
    expect(threadGrants.length).toBeGreaterThan(0);
    await db
      .update(mcpConnectorAuthorizationReviews)
      .set({
        status: "approved",
        approvedIssuer: "https://auth.example.test",
        approvedEndpointOrigins: [],
      })
      .where(eq(mcpConnectorAuthorizationReviews.connectorId, connectorId));
    expect(await offNow()).toEqual(new Set(["web_search"]));

    // 5. Cross-tenant delete is a no-op (grant survives); owner delete removes the row.
    const crossTenantDelete = await api.fetch(
      new Request(`http://localhost/chat/tool-grants/${grantId}`, {
        method: "DELETE",
        headers: {
          cookie: ownerB.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );
    expect(crossTenantDelete.status).toBe(200);
    expect(await crossTenantDelete.json()).toEqual({ deleted: false });
    const afterCrossTenantDelete = await db
      .select({ id: chatToolGrants.id })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.id, grantId));
    expect(afterCrossTenantDelete).toHaveLength(1);

    const ownerDelete = await api.fetch(
      new Request(`http://localhost/chat/tool-grants/${grantId}`, {
        method: "DELETE",
        headers: {
          cookie: ownerA.cookieHeader,
          origin: "http://localhost:3000",
        },
      }),
    );
    expect(ownerDelete.status).toBe(200);
    expect(await ownerDelete.json()).toEqual({ deleted: true });

    const remainingGrants = await db
      .select({ id: chatToolGrants.id })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.id, grantId));
    expect(remainingGrants).toHaveLength(0);
  });
});
