import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import { member, organizationTwoFactorPolicy } from "@/api/db/auth-schema";
import { toSafeId } from "@/api/lib/branded-types";
import { changeAccountAccess } from "@/api/lib/db/account-row";
import { mintAgentRunToken } from "@/api/mcp/agent-run-token";
import { authenticateMcpRequest } from "@/api/mcp/auth";
import { MCP_MODES } from "@/api/mcp/constants";
import { resolveMcpSessionContext } from "@/api/mcp/context";
import { McpOrganizationAccessError } from "@/api/mcp/errors";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real Better Auth sessions and PGlite queries run in-process.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const clock = createTestClock();
const unique = () => Bun.randomUUIDv7().replaceAll("-", "");

const authenticateSession = async ({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) => {
  const result = await authenticateMcpRequest("oauth.fixture.token", {
    mode: MCP_MODES[0],
    resolveApiKeySession: async () =>
      await Promise.resolve(panic("OAuth fixture does not resolve API keys")),
    verifyToken: async () =>
      await Promise.resolve({
        sub: userId,
        org_id: organizationId,
        scope: "stella:read",
        client_id: `client-${unique()}`,
        iat: 1_700_000_000,
      }),
  });
  expect(Result.isOk(result)).toBe(true);
  return result.unwrap();
};

const NOT_A_MEMBER = {
  _tag: "McpOrganizationAccessError",
  message: "User is not a member of this organization",
};

describe("resolveMcpSessionContext database admission", () => {
  test("admits an active organization member and refuses non-members and 2FA-policy violations", async () => {
    const ownerA = await createHumanSession({
      email: `marek-owner-${unique()}@stella.dev`,
      orgName: `Marek & Co. ${unique()}`,
      orgSlugPrefix: "marek-co",
    });
    const ownerB = await createHumanSession({
      email: `svoboda-owner-${unique()}@stella.dev`,
      orgName: `Svoboda Law ${unique()}`,
      orgSlugPrefix: "svoboda-law",
    });
    const request = new Request("http://localhost/mcp", { method: "POST" });

    // 1. Active member of Org A is admitted through the production resolver.
    const ownerASession = await authenticateSession({
      organizationId: ownerA.organizationId,
      userId: ownerA.userId,
    });
    const admitted = await resolveMcpSessionContext(ownerASession, { request });
    expect(admitted.organizationId).toBe(
      toSafeId<"organization">(ownerA.organizationId),
    );
    expect(admitted.userId).toBe(toSafeId<"user">(ownerA.userId));
    expect(admitted.memberRole).toBe("owner");

    const caseId = Bun.randomUUIDv7();
    const userId = admitted.userId;
    const pause = await db.transaction(
      async (tx) =>
        await changeAccountAccess(testTransaction(tx), {
          action: "pause",
          userId,
          caseId,
        }),
    );
    if (pause.status !== "paused") {
      expect.unreachable("Expected an account pause");
    }
    expect(
      await rejectionOf(resolveMcpSessionContext(ownerASession, { request })),
    ).toMatchObject(NOT_A_MEMBER);
    await db.transaction(
      async (tx) =>
        await changeAccountAccess(testTransaction(tx), {
          action: "resume",
          userId,
          caseId,
          pauseId: pause.pauseId,
        }),
    );
    expect(
      (await resolveMcpSessionContext(ownerASession, { request })).userId,
    ).toBe(userId);

    // 2. Non-member (Org B user presenting Org A's organizationId) is refused.
    const nonMemberSession = await authenticateSession({
      organizationId: ownerA.organizationId,
      userId: ownerB.userId,
    });
    const nonMemberRejection = await rejectionOf(
      resolveMcpSessionContext(nonMemberSession, { request }),
    );
    expect(nonMemberRejection).toMatchObject(NOT_A_MEMBER);

    // 3. When Org A requires two-factor authentication, a member without 2FA is refused.
    await db
      .insert(organizationTwoFactorPolicy)
      .values({
        organizationId: toSafeId<"organization">(ownerA.organizationId),
        requirement: "required",
      })
      .onConflictDoUpdate({
        target: organizationTwoFactorPolicy.organizationId,
        set: { requirement: "required" },
      });

    const twoFactorRejection = await rejectionOf(
      resolveMcpSessionContext(ownerASession, { request }),
    );
    expect(twoFactorRejection).toMatchObject({
      _tag: "McpOrganizationAccessError",
      refusal: "two_factor_setup_required",
    });
  });

  test("a call of an agent run is refused once its member left the organization, though its run is still open", async () => {
    const owner = await createHumanSession({
      email: `run-owner-${unique()}@stella.dev`,
      orgName: `Run Law ${unique()}`,
      orgSlugPrefix: "run-law",
    });
    const departing = await createHumanSession({
      email: `run-member-${unique()}@stella.dev`,
      orgName: `Departing Law ${unique()}`,
      orgSlugPrefix: "departing-law",
    });
    const request = new Request("http://localhost/mcp", { method: "POST" });
    const organizationId = toSafeId<"organization">(owner.organizationId);
    const userId = toSafeId<"user">(departing.userId);
    await db.insert(member).values({
      id: `member-${unique()}`,
      organizationId,
      userId,
      role: "member",
      createdAt: new Date(clock.now()),
    });
    const run = { organizationId, userId };
    const desktopId = Bun.randomUUIDv7();
    await seedComputer(db, { desktopId, owner: run });
    const { runId } = await seedChatRun(db, {
      desktopId,
      owner: run,
      tokenMatterIds: [],
    });
    const { token } = await mintAgentRunToken({
      kind: "desktop_chat",
      organizationId,
      runId,
      userId,
      workspaceIds: [],
    });
    const call = async () => {
      const session = await authenticateMcpRequest(token, {
        resolveApiKeySession: async () =>
          await Promise.resolve(panic("A run's token is no API key")),
      });
      return await resolveMcpSessionContext(session.unwrap(), { request });
    };
    expect((await call()).userId).toBe(userId);

    await db
      .delete(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, userId),
        ),
      );
    const refused = await rejectionOf(call());
    // Callers tell this refusal from a server fault by its class.
    expect(refused).toBeInstanceOf(McpOrganizationAccessError);
    expect(refused).toMatchObject(NOT_A_MEMBER);
  });
});
