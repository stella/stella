/**
 * Desktop edit session event reads and liveness renewals run in the session's
 * own scope: role `stella`, pinned to the session's workspace, exactly as
 * `authorizeDesktopEditSession` builds it. The policies bound which session
 * rows are reachable; the membership joins and token predicates still decide
 * the answer inside that bound.
 */

import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, TransactionRollbackError } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  authorizeDesktopEditSessionWithDb,
  authorizeExpiredDocxDraft,
  BROWSER_EDIT_LEASE_MS,
  hashDesktopEditSessionToken,
  readDesktopEditSessionEventState,
  readLapsedDesktopEditSession,
  refreshDesktopEditSessionLiveness,
  resolveEditVersionConflict,
  SESSION_TOKEN_TTL_MS,
} from "@/api/lib/desktop-edit-sessions";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

/** Asked for a takeover while a member; has since left the organization. */
const formerRequester = mintAuthProviderId<"user">();
/** Creates a session, then loses the matter membership it depended on. */
const revokedCreator = mintAuthProviderId<"user">();
const createdUsers = [formerRequester, revokedCreator];

/** A matter without a client, reached through membership only. */
const personalMatter = {
  workspaceId: createSafeId<"workspace">(),
  entityId: createSafeId<"entity">(),
  entityVersionId: createSafeId<"entityVersion">(),
};

type SeededSession = {
  id: SafeId<"desktopEditSession">;
  token: string;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  createdBy: SafeId<"user">;
};

let sessions: Record<
  | "withMemberRequest"
  | "withFormerRequest"
  | "revoked"
  | "expired"
  | "closed"
  | "foreign"
  | "ownerOnClientMatter"
  | "ownerOnPersonalMatter",
  SeededSession
>;

const hourFromNow = () => new Date(Date.now() + 60 * 60 * 1000);

const seedSession = async ({
  createdBy,
  entityId,
  entityVersionId,
  organizationId,
  status = "open",
  takeoverRequestedBy = null,
  tokenExpiresAt = hourFromNow(),
  workspaceId,
}: {
  createdBy: SafeId<"user">;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  organizationId: SafeId<"organization">;
  status?: "open" | "finalized";
  takeoverRequestedBy?: SafeId<"user"> | null;
  tokenExpiresAt?: Date;
  workspaceId: SafeId<"workspace">;
}): Promise<SeededSession> => {
  const id = createSafeId<"desktopEditSession">();
  const token = Bun.randomUUIDv7().replaceAll("-", "").repeat(2);
  // A file property of its own per session keeps the one-open-session-per-
  // target index out of the way.
  const propertyId = createSafeId<"property">();
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: `Desktop file ${id}`,
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await testDb.insert(desktopEditSessions).values({
    id,
    workspaceId,
    entityId,
    propertyId,
    baseVersionId: entityVersionId,
    createdBy,
    status,
    fileType: "docx",
    fileName: "desktop.docx",
    checkpointFileId: createSafeId<"userFile">(),
    sessionTokenHash: hashDesktopEditSessionToken(token),
    tokenExpiresAt,
    takeoverRequestedBy,
    takeoverRequestedAt: takeoverRequestedBy === null ? null : new Date(),
  });
  return { id, token, workspaceId, organizationId, createdBy };
};

/** The scope `authorizeDesktopEditSession` hands a session's stream. */
const sessionScope = async <T>(
  session: SeededSession,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await createScopedDb(
    testDb,
    [session.workspaceId],
    session.organizationId,
    session.createdBy,
  )(async (tx) => await fn(testTransaction(tx)));

const readTokenExpiry = async (sessionId: SafeId<"desktopEditSession">) =>
  (
    await testDb
      .select({ tokenExpiresAt: desktopEditSessions.tokenExpiresAt })
      .from(desktopEditSessions)
      .where(eq(desktopEditSessions.id, sessionId))
  ).at(0)?.tokenExpiresAt;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);

  await testDb.insert(user).values([
    {
      id: formerRequester,
      name: "Former requester",
      email: `${formerRequester}@test.local`,
    },
    {
      id: revokedCreator,
      name: "Revoked creator",
      email: `${revokedCreator}@test.local`,
    },
  ]);
  const formerMembershipId = mintAuthProviderIdValue();
  await testDb.insert(member).values([
    {
      id: formerMembershipId,
      organizationId: ids.orgA,
      userId: formerRequester,
      role: "member",
      createdAt: new Date(),
    },
    {
      id: mintAuthProviderIdValue(),
      organizationId: ids.orgA,
      userId: revokedCreator,
      role: "member",
      createdAt: new Date(),
    },
  ]);
  await testDb.insert(workspaces).values({
    id: personalMatter.workspaceId,
    organizationId: ids.orgA,
    clientId: null,
    name: "Personal matter",
    reference: `REF-${personalMatter.workspaceId}`,
    status: "active",
  });
  await testDb.insert(entities).values({
    id: personalMatter.entityId,
    workspaceId: personalMatter.workspaceId,
    kind: "document",
    name: "personal-matter-document",
  });
  await testDb.insert(entityVersions).values({
    id: personalMatter.entityVersionId,
    workspaceId: personalMatter.workspaceId,
    entityId: personalMatter.entityId,
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: ids.wsA1,
    userId: revokedCreator,
  });

  const inWsA2 = {
    createdBy: ids.userA1,
    entityId: ids.entityA2,
    entityVersionId: ids.entityVersionA2,
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
  };
  sessions = {
    withMemberRequest: await seedSession({
      ...inWsA2,
      takeoverRequestedBy: ids.userA2,
    }),
    withFormerRequest: await seedSession({
      ...inWsA2,
      takeoverRequestedBy: formerRequester,
    }),
    expired: await seedSession({
      ...inWsA2,
      tokenExpiresAt: new Date(Date.now() - 60 * 1000),
    }),
    closed: await seedSession({ ...inWsA2, status: "finalized" }),
    revoked: await seedSession({
      createdBy: revokedCreator,
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    }),
    // userA1 also belongs to orgB and its matter wsB1.
    foreign: await seedSession({
      createdBy: ids.userA1,
      entityId: ids.entityB1,
      entityVersionId: ids.entityVersionB1,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
    }),
    // userAdmin owns orgA and holds no matter membership row.
    ownerOnClientMatter: await seedSession({
      createdBy: ids.userAdmin,
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    }),
    ownerOnPersonalMatter: await seedSession({
      createdBy: ids.userAdmin,
      ...personalMatter,
      organizationId: ids.orgA,
    }),
  };

  // The requester leaves after asking; the creator loses the matter.
  await testDb.delete(member).where(eq(member.id, formerMembershipId));
  await testDb
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, revokedCreator),
      ),
    );
});

afterAll(async () => {
  for (const session of Object.values(sessions)) {
    await testDb
      .delete(desktopEditSessions)
      .where(eq(desktopEditSessions.id, session.id));
  }
  await testDb
    .delete(workspaces)
    .where(eq(workspaces.id, personalMatter.workspaceId));
  for (const userId of createdUsers) {
    await testDb.delete(user).where(eq(user.id, userId));
  }
  await releaseTestDb();
});

describe("desktop edit session event state", () => {
  test("names a requester who is a member of the organization", async () => {
    const session = sessions.withMemberRequest;
    const state = await sessionScope(
      session,
      async (tx) => await readDesktopEditSessionEventState(tx, session.id),
    );

    expect(state?.pendingRequest?.requestedByName).toBe("User A2");
    expect(state?.pendingRequest?.requestedAt).toBeInstanceOf(Date);
  });

  test("keeps the request but not the name of a requester who has left", async () => {
    const session = sessions.withFormerRequest;
    const state = await sessionScope(
      session,
      async (tx) => await readDesktopEditSessionEventState(tx, session.id),
    );

    expect(state?.pendingRequest?.requestedByName).toBeNull();
    expect(state?.pendingRequest?.requestedAt).toBeInstanceOf(Date);
  });

  test("reports nothing once the creator loses the matter, although the scope still pins it", async () => {
    const session = sessions.revoked;
    const state = await sessionScope(
      session,
      async (tx) => await readDesktopEditSessionEventState(tx, session.id),
    );

    expect(state).toBeNull();
  });

  test("follows the creator's matter access for an owner without a matter membership", async () => {
    const onClientMatter = await sessionScope(
      sessions.ownerOnClientMatter,
      async (tx) =>
        await readDesktopEditSessionEventState(
          tx,
          sessions.ownerOnClientMatter.id,
        ),
    );
    const onPersonalMatter = await sessionScope(
      sessions.ownerOnPersonalMatter,
      async (tx) =>
        await readDesktopEditSessionEventState(
          tx,
          sessions.ownerOnPersonalMatter.id,
        ),
    );

    expect(onClientMatter).not.toBeNull();
    expect(onPersonalMatter).toBeNull();
  });

  test("cannot reach a session outside the scope's organization", async () => {
    const foreign = sessions.foreign;
    const state = await sessionScope(
      sessions.withMemberRequest,
      async (tx) => await readDesktopEditSessionEventState(tx, foreign.id),
    );

    expect(state).toBeNull();
  });
});

const withRolledBackSession = async (
  check: (tx: Transaction) => Promise<void>,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await transactionScopedDb(testDb)(async (tx) => {
        await check(tx);
        tx.rollback();
      }),
    catch: (error: unknown) => error,
  });
  if (
    Result.isError(result) &&
    !(result.error instanceof TransactionRollbackError)
  ) {
    throw result.error;
  }
  expect(Result.isError(result)).toBe(true);
};

describe("desktop edit session authorization", () => {
  test("only the expiry worker may recover an opted-in stale DOCX checkpoint with continuing write access", async () => {
    await withRolledBackSession(async (tx) => {
      const cutoff = new Date(createTestClock().now());
      const session = sessions.expired;
      const recover = async (target: SeededSession) =>
        await authorizeExpiredDocxDraft(
          {
            sessionId: target.id,
            tokenHash: hashDesktopEditSessionToken(target.token),
            type: "expiry",
            cutoff,
          },
          tx,
        );
      const update = async (
        values: Partial<typeof desktopEditSessions.$inferInsert>,
      ) => {
        await tx
          .update(desktopEditSessions)
          .set(values)
          .where(eq(desktopEditSessions.id, session.id));
      };
      await update({
        checkpointUpdatedAt: cutoff,
        tokenExpiresAt: new Date(0),
      });
      expect((await recover(session)).status).toBe("missing");
      await update({ onExpiry: "finalize" });
      expect((await recover(session)).status).toBe("authorized");
      expect(
        (
          await authorizeDesktopEditSessionWithDb(
            { sessionId: session.id, sessionToken: session.token },
            tx,
          )
        ).status,
      ).toBe("token-expired");
      await update({
        sessionTokenHash: hashDesktopEditSessionToken("rotated"),
      });
      expect((await recover(session)).status).toBe("token-mismatch");
      await update({
        sessionTokenHash: hashDesktopEditSessionToken(session.token),
        fileType: "xlsx",
      });
      expect((await recover(session)).status).toBe("missing");
      await update({ fileType: "docx", checkpointUpdatedAt: null });
      expect((await recover(session)).status).toBe("missing");
      await update({ onExpiry: "expire" });
      for (const [target, expected] of [
        [sessions.revoked, "permission-revoked"],
        [sessions.closed, "missing"],
      ] as const) {
        await tx
          .update(desktopEditSessions)
          .set({
            onExpiry: "finalize",
            checkpointUpdatedAt: cutoff,
            tokenExpiresAt: new Date(0),
          })
          .where(eq(desktopEditSessions.id, target.id));
        expect((await recover(target)).status).toBe(expected);
      }
    });
  });

  test.each([
    ["revoked", "edits", { status: "missing", reason: "ended" }],
    ["revoked", "lost the matter", { status: "permission-revoked" }],
    ["cancelled", "lost the matter", { status: "permission-revoked" }],
    ["finalized", "lost the matter", { status: "missing", reason: "ended" }],
  ] as const)(
    "a %s edit whose holder %s says whether its text can still be uploaded",
    async (status, access, expected) => {
      const session =
        access === "edits" ? sessions.withMemberRequest : sessions.revoked;
      await withRolledBackSession(async (tx) => {
        await tx
          .update(desktopEditSessions)
          .set({
            status,
            closedAt: new Date(createTestClock().now()),
            closeReason: status === "revoked" ? "access_removed" : null,
          })
          .where(eq(desktopEditSessions.id, session.id));
        const authorize = async (sessionToken: string) =>
          await authorizeDesktopEditSessionWithDb(
            { sessionId: session.id, sessionToken },
            tx,
          );
        expect(await authorize(session.token)).toEqual(expected);
        expect(await readLapsedDesktopEditSession(tx, session.id)).toEqual(
          expected,
        );
        // Without the edit's token nothing is said about its holder.
        expect(await authorize("another token")).toEqual({
          status: "missing",
          reason: "ended",
        });
      });
    },
  );

  test("authorizes an owner without a matter membership on a client matter", async () => {
    const session = sessions.ownerOnClientMatter;
    const result = await transactionScopedDb(testDb)(
      async (tx) =>
        await authorizeDesktopEditSessionWithDb(
          { sessionId: session.id, sessionToken: session.token },
          tx,
        ),
    );

    expect(result.status).toBe("authorized");
  });

  test("refuses an owner without a matter membership on a matter without a client", async () => {
    const session = sessions.ownerOnPersonalMatter;
    const result = await transactionScopedDb(testDb)(
      async (tx) =>
        await authorizeDesktopEditSessionWithDb(
          { sessionId: session.id, sessionToken: session.token },
          tx,
        ),
    );

    expect(result.status).toBe("permission-revoked");
  });
});

describe("desktop edit session liveness", () => {
  test("refresh uses the current row's browser or native lease", async () => {
    await withRolledBackSession(async (tx) => {
      const session = sessions.withFormerRequest;
      const renew = async (onExpiry: "finalize" | "expire") => {
        await tx
          .update(desktopEditSessions)
          .set({ onExpiry })
          .where(eq(desktopEditSessions.id, session.id));
        expect(
          await refreshDesktopEditSessionLiveness(tx, {
            sessionId: session.id,
            sessionToken: session.token,
            userId: session.createdBy,
          }),
        ).toBe(true);
        const [row] = await tx
          .select({ expires: desktopEditSessions.tokenExpiresAt })
          .from(desktopEditSessions)
          .where(eq(desktopEditSessions.id, session.id));
        return row?.expires.getTime() ?? panic("Session missing after refresh");
      };
      const browser = await renew("finalize");
      const native = await renew("expire");
      expect(
        Math.abs(
          native - browser - (SESSION_TOKEN_TTL_MS - BROWSER_EDIT_LEASE_MS),
        ),
      ).toBeLessThan(5000);
    });
  });
  test("extends a live session for its creator and token", async () => {
    const session = sessions.withMemberRequest;
    const before = await readTokenExpiry(session.id);

    const refreshed = await sessionScope(
      session,
      async (tx) =>
        await refreshDesktopEditSessionLiveness(tx, {
          sessionId: session.id,
          sessionToken: session.token,
          userId: session.createdBy,
        }),
    );

    expect(refreshed).toBe(true);
    expect((await readTokenExpiry(session.id))?.getTime()).toBeGreaterThan(
      before?.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });

  test("refuses a wrong token", async () => {
    const session = sessions.withFormerRequest;

    const refreshed = await sessionScope(
      session,
      async (tx) =>
        await refreshDesktopEditSessionLiveness(tx, {
          sessionId: session.id,
          sessionToken: sessions.withMemberRequest.token,
          userId: session.createdBy,
        }),
    );

    expect(refreshed).toBe(false);
  });

  test("refuses an expired token", async () => {
    const session = sessions.expired;

    const refreshed = await sessionScope(
      session,
      async (tx) =>
        await refreshDesktopEditSessionLiveness(tx, {
          sessionId: session.id,
          sessionToken: session.token,
          userId: session.createdBy,
        }),
    );

    expect(refreshed).toBe(false);
  });

  test("refuses a closed session", async () => {
    const session = sessions.closed;

    const refreshed = await sessionScope(
      session,
      async (tx) =>
        await refreshDesktopEditSessionLiveness(tx, {
          sessionId: session.id,
          sessionToken: session.token,
          userId: session.createdBy,
        }),
    );

    expect(refreshed).toBe(false);
  });

  test("cannot extend a session outside the scope's organization, even with its token", async () => {
    const foreign = sessions.foreign;
    const before = await readTokenExpiry(foreign.id);

    const refreshed = await sessionScope(
      sessions.withMemberRequest,
      async (tx) =>
        await refreshDesktopEditSessionLiveness(tx, {
          sessionId: foreign.id,
          sessionToken: foreign.token,
          userId: foreign.createdBy,
        }),
    );

    expect(refreshed).toBe(false);
    expect(await readTokenExpiry(foreign.id)).toEqual(before);
  });
});

describe("version conflict decisions", () => {
  test("only explicit discard can cancel a browser draft, and only while the base differs", () => {
    const baseVersionId = createSafeId<"entityVersion">();
    const newer = createSafeId<"entityVersion">();
    for (const onExpiry of ["finalize", "expire"] as const) {
      const session = { onExpiry, fileType: "docx", baseVersionId } as const;
      const decide = (
        currentVersionId: typeof baseVersionId,
        onConflict?: "discard",
        sharedEdit: "editing" | "unsaved" | "replaceable" = "replaceable",
        publishable = true,
      ) =>
        resolveEditVersionConflict({
          session,
          currentVersionId,
          sharedEdit,
          onConflict,
          publishable,
        });
      expect(decide(baseVersionId)).toBe("continue");
      expect(decide(baseVersionId, "discard")).toBe("stale");
      expect(decide(baseVersionId, undefined, "replaceable", false)).toBe(
        "keep",
      );
      expect(decide(newer)).toBe(onExpiry === "finalize" ? "retain" : "cancel");
      expect(decide(newer, "discard")).toBe(
        onExpiry === "finalize" ? "discard" : "stale",
      );
      // Text in a shared edit diverges from the draft like a newer version.
      for (const sharedEdit of ["editing", "unsaved"] as const) {
        expect(decide(baseVersionId, undefined, sharedEdit)).toBe(
          onExpiry === "finalize" ? "retain" : "cancel",
        );
        expect(decide(baseVersionId, "discard", sharedEdit)).toBe(
          onExpiry === "finalize" ? "discard" : "stale",
        );
      }
    }
  });
});
