import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { DESKTOP_HANDOFF_FAILURE } from "@stll/api-contract/desktop-handoff";
import { rejectionOf } from "@stll/property-testing/rejection";

import { member } from "@/api/db/auth-schema";
import { SETTING_WORKSPACE_IDS } from "@/api/db/rls";
import type { rootDb, Transaction } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  auditLogs,
  entities,
  entityVersions,
  pdfSigningSessions,
  properties,
  workspaces,
} from "@/api/db/schema";
import {
  createSafeDb,
  createScopedDb,
  createTenantlessDb,
} from "@/api/db/scoped";
import { cancelPdfSigningSession } from "@/api/handlers/entities/pdf-signing-sessions";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { closePdfSigningSession } from "@/api/lib/files/pdf-signing/close-session";
import { holdCurrentPdfSigningWriteAuthority } from "@/api/lib/files/pdf-signing/finalize";
import {
  claimFinalizeAttempt,
  MAX_FINALIZE_ATTEMPTS,
  releaseFinalizeAttempt,
  storeDesktopSignature,
} from "@/api/lib/files/pdf-signing/finalize-attempts";
import { storePreparedState } from "@/api/lib/files/pdf-signing/prepared-state";
import {
  authorizePdfSigningSession,
  createPdfSigningToken,
  hashPdfSigningToken,
  lockedCreatorAccess,
  openPdfSigningSession,
  recordPdfSigningHandoffFailure,
  redeemPdfSigningHandoff,
} from "@/api/lib/files/pdf-signing/sessions";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { TokenScopedDatabase } from "@/api/lib/root-scoped-db";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** As `db/scoped.ts` opens a transaction for a caller who reaches no matter. */
const enterApplicationRoleWithoutMatters = async (
  tx: Transaction,
): Promise<void> => {
  await tx.execute(
    sql`SELECT set_config(${SETTING_WORKSPACE_IDS}, '{}', true)`,
  );
  await tx.execute(sql`SET LOCAL ROLE stella`);
};

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
let db: typeof rootDb;
const createdSessionIds: SafeId<"pdfSigningSession">[] = [];

const MINUTE_MS = 60_000;

/** A matter without a client in tenant A, reached through membership only. */
const personalMatter = {
  baseVersionId: createSafeId<"entityVersion">(),
  entityId: createSafeId<"entity">(),
  propertyId: createSafeId<"property">(),
  workspaceId: createSafeId<"workspace">(),
};

const recordedAuditEvents: AuditEvent[] = [];
const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  recordedAuditEvents.push(...(Array.isArray(event) ? event : [event]));
};

type SeedOptions = {
  /** A creator other than the tenant's own member. */
  createdBy?: string;
  handoffExpiresAt?: Date;
  tenant?: "a" | "b" | "personal";
};

const seedHandoff = async ({
  createdBy,
  handoffExpiresAt = new Date(Date.now() + 2 * MINUTE_MS),
  tenant = "a",
}: SeedOptions = {}) => {
  const sessionId = createSafeId<"pdfSigningSession">();
  const handoffToken = createPdfSigningToken({ userId: null });
  const tenantIds = {
    a: {
      baseVersionId: ids.entityVersionA1,
      createdBy: ids.userA1,
      entityId: ids.entityA1,
      propertyId: ids.filePropertyA1,
      workspaceId: ids.wsA1,
    },
    b: {
      baseVersionId: ids.entityVersionB1,
      createdBy: ids.userB1,
      entityId: ids.entityB1,
      propertyId: ids.filePropertyB1,
      workspaceId: ids.wsB1,
    },
    personal: { ...personalMatter, createdBy: ids.userA1 },
  }[tenant];

  // `pdf_signing_sessions_open_uidx` allows one open exchange per person per
  // file field, so each seeded row replaces the tenant's previous one.
  await testDb
    .delete(pdfSigningSessions)
    .where(eq(pdfSigningSessions.workspaceId, tenantIds.workspaceId));

  await testDb.insert(pdfSigningSessions).values({
    ...tenantIds,
    ...(createdBy !== undefined && { createdBy }),
    handoffExpiresAt,
    handoffTokenHash: hashPdfSigningToken(handoffToken),
    id: sessionId,
    tokenExpiresAt: handoffExpiresAt,
  });
  createdSessionIds.push(sessionId);

  return { handoffToken, sessionId, workspaceId: tenantIds.workspaceId };
};

/** The application role on the test database, as the token paths use it. */
const testTokenDb = (): TokenScopedDatabase => ({
  scoped:
    ({ organizationId, userId, workspaceIds }) =>
    async <T>(callback: (tx: Transaction) => Promise<T>) =>
      createScopedDb(
        testDb,
        workspaceIds,
        organizationId,
        userId,
      )(async (tx) => {
        // Transition statements use Bun SQL's array result; PGlite wraps those rows.
        const bunRowsTx = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === "execute") {
              return async (query: SQL) => (await tx.execute(query)).rows;
            }
            return Reflect.get(target, key, receiver) as unknown;
          },
        });
        return callback(testTransaction(bunRowsTx));
      }),
  tenantless: driverScopedDb(createTenantlessDb(testDb)),
});
let tokenDb: TokenScopedDatabase;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  db = asTestRaw<typeof rootDb>(testDb);
  tokenDb = testTokenDb();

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
    id: personalMatter.baseVersionId,
    workspaceId: personalMatter.workspaceId,
    entityId: personalMatter.entityId,
  });
  await testDb.insert(properties).values({
    id: personalMatter.propertyId,
    workspaceId: personalMatter.workspaceId,
    name: "Signed file",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
});

afterAll(async () => {
  try {
    if (createdSessionIds.length > 0) {
      await testDb
        .delete(pdfSigningSessions)
        .where(inArray(pdfSigningSessions.id, createdSessionIds));
    }
    await testDb
      .delete(workspaces)
      .where(eq(workspaces.id, personalMatter.workspaceId));
  } finally {
    await releaseRlsFixture();
  }
});

describe("pdf signing handoff redemption", () => {
  test("a different account cannot consume another account's signing link", async () => {
    const { handoffToken } = await seedHandoff();
    for (const identity of [
      { userId: ids.userB1, organizationId: ids.orgA },
      { userId: ids.userA1, organizationId: ids.orgB },
      { userId: ids.userB1, organizationId: ids.orgB },
    ]) {
      expect(
        await redeemPdfSigningHandoff(handoffToken, tokenDb, { identity }),
      ).toBeNull();
    }
    expect(
      await redeemPdfSigningHandoff(handoffToken, tokenDb, {
        identity: { userId: ids.userA1, organizationId: ids.orgA },
      }),
    ).not.toBeNull();
  });

  test("mints a session token once and refuses every later redemption", async () => {
    const { handoffToken, sessionId } = await seedHandoff();

    const first = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });
    expect(first).not.toBeNull();
    expect(first?.sessionId).toBe(sessionId);
    expect(first?.sessionToken).toMatch(/^[0-9a-f]{64}$/u);

    // The row itself arbitrates: the second attempt matches no row.
    expect(
      await redeemPdfSigningHandoff(handoffToken, tokenDb, {
        identity: { userId: ids.userA1, organizationId: ids.orgA },
      }),
    ).toBeNull();

    const rows = await testDb
      .select({
        handoffConsumedAt: pdfSigningSessions.handoffConsumedAt,
        sessionTokenHash: pdfSigningSessions.sessionTokenHash,
      })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)?.handoffConsumedAt).not.toBeNull();
    expect(rows.at(0)?.sessionTokenHash).toBe(
      hashPdfSigningToken(first?.sessionToken ?? ""),
    );
  });

  test("refuses a handoff whose creator lost access before it was redeemed", async () => {
    // Tenant B's member holds no role in tenant A's workspace: the same
    // shape as a member removed after minting the link.
    const { handoffToken, sessionId } = await seedHandoff({
      createdBy: ids.userB1,
    });

    expect(
      await redeemPdfSigningHandoff(handoffToken, tokenDb, {
        identity: { userId: ids.userB1, organizationId: ids.orgA },
      }),
    ).toBeNull();

    const rows = await testDb
      .select({ sessionTokenHash: pdfSigningSessions.sessionTokenHash })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)?.sessionTokenHash).toBeNull();
  });

  test("follows the creator's matter access for an owner without a matter membership", async () => {
    // userAdmin owns tenant A and holds no matter membership row.
    const identity = { userId: ids.userAdmin, organizationId: ids.orgA };
    const onClientMatter = await seedHandoff({ createdBy: ids.userAdmin });
    const onPersonalMatter = await seedHandoff({
      createdBy: ids.userAdmin,
      tenant: "personal",
    });

    expect(
      await redeemPdfSigningHandoff(onClientMatter.handoffToken, tokenDb, {
        identity,
      }),
    ).not.toBeNull();
    expect(
      await redeemPdfSigningHandoff(onPersonalMatter.handoffToken, tokenDb, {
        identity,
      }),
    ).toBeNull();
  });

  test("spends nothing unless the whole redemption commits", async () => {
    const { handoffToken, sessionId } = await seedHandoff();

    // Access check, consumption and descriptor read are one transaction:
    // failing at its very end leaves the handoff as it was.
    const failed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
      afterConsume: async () => {
        throw new Error("interrupted before commit");
      },
    }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);

    const rows = await testDb
      .select({
        handoffConsumedAt: pdfSigningSessions.handoffConsumedAt,
        sessionTokenHash: pdfSigningSessions.sessionTokenHash,
      })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)).toEqual({
      handoffConsumedAt: null,
      sessionTokenHash: null,
    });
    // The same link still works once, as if the failed attempt never ran.
    expect(
      await redeemPdfSigningHandoff(handoffToken, tokenDb, {
        identity: { userId: ids.userA1, organizationId: ids.orgA },
      }),
    ).not.toBeNull();
  });

  test("locks the creator's access rows while redeeming", async () => {
    // The row locks are what order a racing revocation against redemption;
    // assert they are taken rather than trusting a comment.
    const statements = await testDb.transaction(async (tx) => {
      const access = lockedCreatorAccess(testTransaction(tx), {
        createdBy: ids.userA1,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
      });
      return [access.role.toSQL().sql, access.membership.toSQL().sql];
    });
    for (const statement of statements) {
      expect(statement).toMatch(/ for share$/u);
    }
  });

  test("refuses a handoff whose deep link has expired", async () => {
    const { handoffToken, sessionId } = await seedHandoff({
      handoffExpiresAt: new Date(Date.now() - MINUTE_MS),
    });

    expect(
      await redeemPdfSigningHandoff(handoffToken, tokenDb, {
        identity: { userId: ids.userA1, organizationId: ids.orgA },
      }),
    ).toBeNull();

    const rows = await testDb
      .select({ sessionTokenHash: pdfSigningSessions.sessionTokenHash })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    // A refused redemption must not leave a usable session token behind.
    expect(rows.at(0)?.sessionTokenHash).toBeNull();
  });

  test("refuses an unknown handoff token without touching other exchanges", async () => {
    const { sessionId } = await seedHandoff();

    expect(
      await redeemPdfSigningHandoff(
        createPdfSigningToken({ userId: null }),
        tokenDb,
        {
          identity: { userId: ids.userA1, organizationId: ids.orgA },
        },
      ),
    ).toBeNull();

    const rows = await testDb
      .select({ handoffConsumedAt: pdfSigningSessions.handoffConsumedAt })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)?.handoffConsumedAt).toBeNull();
  });
});

describe("pdf signing session authorization", () => {
  test("scopes an authorized session to the workspace that owns it", async () => {
    const { handoffToken, sessionId, workspaceId } = await seedHandoff();
    const redeemed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });
    expect(redeemed).not.toBeNull();

    const authorized = await authorizePdfSigningSession(
      {
        sessionId,
        sessionToken: redeemed?.sessionToken ?? "",
      },
      tokenDb,
    );
    expect(authorized.status).toBe("authorized");
    if (authorized.status !== "authorized") {
      return;
    }
    expect(authorized.value.workspaceId).toBe(workspaceId);
    expect(authorized.value.userId).toBe(ids.userA1);
  });

  test("refuses a session on a matter without a client to an owner without a matter membership", async () => {
    const { sessionId } = await seedHandoff({
      createdBy: ids.userAdmin,
      tenant: "personal",
    });
    const sessionToken = createPdfSigningToken({ userId: null });
    await testDb
      .update(pdfSigningSessions)
      .set({
        handoffConsumedAt: new Date(),
        sessionTokenHash: hashPdfSigningToken(sessionToken),
        tokenExpiresAt: new Date(Date.now() + 10 * MINUTE_MS),
      })
      .where(eq(pdfSigningSessions.id, sessionId));

    const authorized = await authorizePdfSigningSession(
      { sessionId, sessionToken },
      tokenDb,
    );
    expect(authorized.status).toBe("permission-revoked");
  });

  test("holds current write authority again at signed-version commit", async () => {
    const { handoffToken, sessionId } = await seedHandoff();
    const redeemed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });
    const authorized = await authorizePdfSigningSession(
      { sessionId, sessionToken: redeemed?.sessionToken ?? "" },
      tokenDb,
    );
    expect(authorized.status).toBe("authorized");
    if (authorized.status !== "authorized") {
      return;
    }

    await testDb
      .update(member)
      .set({ role: "external" })
      .where(eq(member.id, ids.memberA1org));
    try {
      expect(
        await transactionScopedDb(testDb)(
          async (tx) =>
            await holdCurrentPdfSigningWriteAuthority(
              tx,
              authorized.value,
              "no key update",
            ),
        ),
      ).toBe(false);
    } finally {
      await testDb
        .update(member)
        .set({ role: "member" })
        .where(eq(member.id, ids.memberA1org));
    }
  });

  test("refuses another tenant's session token for this session", async () => {
    const mine = await seedHandoff();
    const theirs = await seedHandoff({ tenant: "b" });

    const redeemedMine = await redeemPdfSigningHandoff(
      mine.handoffToken,
      tokenDb,
      { identity: { userId: ids.userA1, organizationId: ids.orgA } },
    );
    const redeemedTheirs = await redeemPdfSigningHandoff(
      theirs.handoffToken,
      tokenDb,
      { identity: { userId: ids.userB1, organizationId: ids.orgB } },
    );
    expect(redeemedMine?.sessionToken).toBeDefined();
    expect(redeemedTheirs?.sessionToken).toBeDefined();

    // Each token authorizes its own session, so the cross pairing below is
    // rejected for the pairing and not because either token is unusable.
    expect(
      (
        await authorizePdfSigningSession(
          {
            sessionId: theirs.sessionId,
            sessionToken: redeemedTheirs?.sessionToken ?? "",
          },
          tokenDb,
        )
      ).status,
    ).toBe("authorized");

    expect(
      (
        await authorizePdfSigningSession(
          {
            sessionId: mine.sessionId,
            sessionToken: redeemedTheirs?.sessionToken ?? "",
          },
          tokenDb,
        )
      ).status,
    ).toBe("missing");
  });

  test("refuses a session token past its own expiry", async () => {
    const { handoffToken, sessionId } = await seedHandoff();
    const redeemed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });

    await testDb
      .update(pdfSigningSessions)
      .set({ tokenExpiresAt: new Date(Date.now() - MINUTE_MS) })
      .where(eq(pdfSigningSessions.id, sessionId));

    expect(
      (
        await authorizePdfSigningSession(
          {
            sessionId,
            sessionToken: redeemed?.sessionToken ?? "",
          },
          tokenDb,
        )
      ).status,
    ).toBe("token-expired");
  });

  test("refuses a session the browser already cancelled", async () => {
    const { handoffToken, sessionId } = await seedHandoff();
    const redeemed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });

    await testDb
      .update(pdfSigningSessions)
      .set({ closeReason: "user_cancelled", status: "cancelled" })
      .where(eq(pdfSigningSessions.id, sessionId));

    expect(
      (
        await authorizePdfSigningSession(
          {
            sessionId,
            sessionToken: redeemed?.sessionToken ?? "",
          },
          tokenDb,
        )
      ).status,
    ).toBe("missing");
  });

  test("round-trips the signer certificate through the bytea column", async () => {
    const { handoffToken, sessionId } = await seedHandoff();
    const redeemed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });
    const certificate = new Uint8Array([0x30, 0x82, 0x00, 0xff, 0x00, 0x7f]);

    await testDb
      .update(pdfSigningSessions)
      .set({
        digestHex: "a".repeat(64),
        keyType: "RSA",
        signerCertificateChain: ["Zm9v"],
        signerCertificateDer: Buffer.from(certificate),
        signingTime: new Date("2026-06-01T12:00:00.000Z"),
      })
      .where(eq(pdfSigningSessions.id, sessionId));

    const authorized = await authorizePdfSigningSession(
      {
        sessionId,
        sessionToken: redeemed?.sessionToken ?? "",
      },
      tokenDb,
    );
    expect(authorized.status).toBe("authorized");
    if (authorized.status !== "authorized") {
      return;
    }
    expect([...(authorized.value.signerCertificateDer ?? [])]).toEqual([
      ...certificate,
    ]);
    expect(authorized.value.signerCertificateChain).toEqual(["Zm9v"]);
    expect(authorized.value.keyType).toBe("RSA");
  });
});

describe("pdf signing finalization attempts", () => {
  test.each(["close", "browser-cancel"] as const)(
    "%s records one current cancellation and leaves repeats unchanged",
    async (owner) => {
      const { sessionId } = await seedHandoff();
      const safeDb = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
      const request = new Request("https://example.test/pdf-signing-session");
      const audit = createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        request,
        server: null,
      });
      const close = async (targetId = sessionId) =>
        owner === "close"
          ? await closePdfSigningSession({
              closeReason: "user_cancelled",
              recordAuditEvent: audit,
              safeDb: async (run, retry) =>
                await safeDb(
                  async (tx) => await run(testTransaction(tx)),
                  retry,
                ),
              sessionId: targetId,
            })
          : await cancelPdfSigningSession.handler(
              asTestRaw<Parameters<typeof cancelPdfSigningSession.handler>[0]>({
                params: { sessionId: targetId },
                recordAuditEvent: audit,
                safeDb,
                user: { id: ids.userA1 },
                session: { activeOrganizationId: ids.orgA },
                memberRole: sessionMemberRole("owner"),
                getWorkspaceAccess: async () => ({
                  id: ids.wsA1,
                  status: "active",
                }),
                getActiveWorkspaceIds: async () => [ids.wsA1],
                scopedDb: createScopedDb(
                  testDb,
                  [ids.wsA1],
                  ids.orgA,
                  ids.userA1,
                ),
                getOrgAISettings: createTestOrgAISettingsGetter(),
                workspaceId: ids.wsA1,
                request,
                route:
                  "/v1/entities/:workspaceId/pdf-signing-sessions/:sessionId/cancel",
              }),
            );
      try {
        const firstClose = await close();
        if (owner === "browser-cancel") {
          expect(firstClose).toMatchObject({
            status: "cancelled",
            closeReason: "user_cancelled",
          });
        }
        const beforeRepeat =
          (
            await testDb
              .select()
              .from(pdfSigningSessions)
              .where(eq(pdfSigningSessions.id, sessionId))
          ).at(0) ?? panic("The cancelled signing fixture disappeared");
        expect(beforeRepeat).toMatchObject({
          status: "cancelled",
          closeReason: "user_cancelled",
        });
        expect(beforeRepeat.closedAt).toBeInstanceOf(Date);
        await close();
        expect(
          (
            await testDb
              .select()
              .from(pdfSigningSessions)
              .where(eq(pdfSigningSessions.id, sessionId))
          ).at(0),
        ).toEqual(beforeRepeat);
        const audits = await testDb
          .select({
            action: auditLogs.action,
            resourceType: auditLogs.resourceType,
            changes: auditLogs.changes,
            metadata: auditLogs.metadata,
          })
          .from(auditLogs)
          .where(eq(auditLogs.resourceId, sessionId));
        expect(audits).toEqual([
          {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
            changes: { status: { old: "open", new: "cancelled" } },
            metadata: expect.objectContaining({
              closeReason: "user_cancelled",
            }),
          },
        ]);
        if (owner === "browser-cancel") {
          expect(
            await close(createSafeId<"pdfSigningSession">()),
          ).toMatchObject({
            code: 404,
            response: { code: "pdf_signing_session_not_found" },
          });
        }
      } finally {
        await testDb
          .delete(auditLogs)
          .where(eq(auditLogs.resourceId, sessionId));
      }
    },
  );

  test("keeps the first signature and refuses a different one", async () => {
    const { sessionId } = await seedHandoff();
    const signature = new Uint8Array([1, 2, 3]);

    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await storeDesktopSignature({
            recordAuditEvent,
            sessionId,
            signature,
            tx,
          }),
      ),
    ).toEqual({ status: "stored" });
    // Repeating the same signature is how a retry resends it.
    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await storeDesktopSignature({
            recordAuditEvent,
            sessionId,
            signature,
            tx,
          }),
      ),
    ).toEqual({ status: "stored" });
    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await storeDesktopSignature({
            recordAuditEvent,
            sessionId,
            signature: new Uint8Array([9, 9, 9]),
            tx,
          }),
      ),
    ).toEqual({ status: "conflict" });

    const rows = await testDb
      .select({ signature: pdfSigningSessions.signature })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect([...(rows.at(0)?.signature ?? [])]).toEqual([1, 2, 3]);
  });

  test("leases each attempt and caps how many there are", async () => {
    const { sessionId } = await seedHandoff();
    const start = new Date();
    const claim = async (now: Date) =>
      await transactionScopedDb(testDb)(
        async (tx) =>
          await claimFinalizeAttempt({
            recordAuditEvent,
            now,
            sessionId,
            tx,
          }),
      );

    expect(await claim(start)).toEqual({ status: "claimed", attempt: 1 });
    // A retry racing a live attempt waits instead of embedding twice.
    expect(await claim(start)).toEqual({ status: "in-progress" });

    await transactionScopedDb(testDb)(
      async (tx) =>
        await releaseFinalizeAttempt({
          recordAuditEvent,
          attempt: 1,
          sessionId,
          tx,
        }),
    );
    expect(await claim(start)).toEqual({ status: "claimed", attempt: 2 });

    // An attempt that died without releasing stops blocking once its lease
    // lapses.
    const afterLease = new Date(start.getTime() + 10 * MINUTE_MS);
    expect(await claim(afterLease)).toEqual({ status: "claimed", attempt: 3 });

    await transactionScopedDb(testDb)(
      async (tx) =>
        await releaseFinalizeAttempt({
          recordAuditEvent,
          attempt: 3,
          sessionId,
          tx,
        }),
    );
    expect(MAX_FINALIZE_ATTEMPTS).toBe(3);
    expect(await claim(afterLease)).toEqual({ status: "exhausted" });
  });

  test("an attempt that outlived its lease cannot disturb the one that took over", async () => {
    const { sessionId } = await seedHandoff();
    const start = new Date();
    const claim = async (now: Date) =>
      await transactionScopedDb(testDb)(
        async (tx) =>
          await claimFinalizeAttempt({
            recordAuditEvent,
            now,
            sessionId,
            tx,
          }),
      );
    const lapsed = new Date(start.getTime() + 10 * MINUTE_MS);

    expect(await claim(start)).toEqual({ status: "claimed", attempt: 1 });
    // Attempt 1 runs past its lease; attempt 2 takes over.
    expect(await claim(lapsed)).toEqual({ status: "claimed", attempt: 2 });

    // Attempt 1 finally fails: its release and its close are both fenced
    // off, so attempt 2 keeps its lease and the exchange stays open.
    await transactionScopedDb(testDb)(
      async (tx) =>
        await releaseFinalizeAttempt({
          recordAuditEvent,
          attempt: 1,
          sessionId,
          tx,
        }),
    );
    const auditsBeforeClose = recordedAuditEvents.length;
    const closed = await closePdfSigningSession({
      attempt: 1,
      closeReason: "signing_failed",
      recordAuditEvent,
      safeDb: safeDbFromScoped(transactionScopedDb(testDb)),
      sessionId,
    });
    expect(Result.isOk(closed)).toBe(true);
    expect(recordedAuditEvents).toHaveLength(auditsBeforeClose);
    expect(await claim(new Date(lapsed.getTime() + 1000))).toEqual({
      status: "in-progress",
    });
    const rows = await testDb
      .select({ status: pdfSigningSessions.status })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)?.status).toBe("open");
  });

  test("the last attempt still running is in progress, not exhausted", async () => {
    const { sessionId } = await seedHandoff();
    const start = new Date();
    await testDb
      .update(pdfSigningSessions)
      .set({ finalizeAttempts: MAX_FINALIZE_ATTEMPTS - 1 })
      .where(eq(pdfSigningSessions.id, sessionId));

    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await claimFinalizeAttempt({
            recordAuditEvent,
            now: start,
            sessionId,
            tx,
          }),
      ),
    ).toEqual({ status: "claimed", attempt: MAX_FINALIZE_ATTEMPTS });
    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await claimFinalizeAttempt({
            recordAuditEvent,
            now: start,
            sessionId,
            tx,
          }),
      ),
    ).toEqual({ status: "in-progress" });
  });

  test("never claims or stores on a closed exchange", async () => {
    const { sessionId } = await seedHandoff();
    await testDb
      .update(pdfSigningSessions)
      .set({ closeReason: "user_cancelled", status: "cancelled" })
      .where(eq(pdfSigningSessions.id, sessionId));

    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await claimFinalizeAttempt({
            recordAuditEvent,
            now: new Date(),
            sessionId,
            tx,
          }),
      ),
    ).toEqual({ status: "closed" });
    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await storeDesktopSignature({
            recordAuditEvent,
            sessionId,
            signature: new Uint8Array([1]),
            tx,
          }),
      ),
    ).toEqual({ status: "closed" });
  });

  test("tells the token holder which version a finalized exchange produced", async () => {
    const { handoffToken, sessionId } = await seedHandoff();
    const redeemed = await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });
    await testDb
      .update(pdfSigningSessions)
      .set({ finalizedVersionId: ids.entityVersionA1, status: "finalized" })
      .where(eq(pdfSigningSessions.id, sessionId));

    const answered = await authorizePdfSigningSession(
      {
        sessionId,
        sessionToken: redeemed?.sessionToken ?? "",
      },
      tokenDb,
    );
    expect(answered.status).toBe("finalized");
    if (answered.status === "finalized") {
      expect(answered.versionId).toBe(ids.entityVersionA1);
    }

    // Anyone else still learns nothing.
    expect(
      (
        await authorizePdfSigningSession(
          {
            sessionId,
            sessionToken: createPdfSigningToken({ userId: null }),
          },
          tokenDb,
        )
      ).status,
    ).toBe("missing");
  });
});

describe("opening a pdf signing exchange", () => {
  const redeem = async (handoffToken: string) =>
    await redeemPdfSigningHandoff(handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    });
  const openFor = async ({ afterMs = 0, createdBy = ids.userA1 } = {}) => {
    const now = new Date(Date.now() + afterMs);
    const id = createSafeId<"pdfSigningSession">();
    const handoffToken = createPdfSigningToken({ userId: null });
    createdSessionIds.push(id);
    const expiresAt = new Date(now.getTime() + 2 * MINUTE_MS);
    const opened = await transactionScopedDb(testDb)(
      async (tx) =>
        await openPdfSigningSession({
          recordAuditEvent,
          now,
          tx,
          values: {
            baseVersionId: ids.entityVersionA1,
            createdBy,
            entityId: ids.entityA1,
            handoffExpiresAt: expiresAt,
            handoffTokenHash: hashPdfSigningToken(handoffToken),
            id,
            propertyId: ids.filePropertyA1,
            tokenExpiresAt: expiresAt,
            workspaceId: ids.wsA1,
          },
        }),
    );
    return { handoffToken, id, opened };
  };

  test("opens only on the version that was checked, while it is current", async () => {
    await testDb
      .delete(pdfSigningSessions)
      .where(eq(pdfSigningSessions.workspaceId, ids.wsA1));
    // A version of the same document that is not its current one: what a
    // concurrent upload leaves the earlier checks pointing at.
    const stale = createSafeId<"entityVersion">();
    await testDb.insert(entityVersions).values({
      entityId: ids.entityA1,
      id: stale,
      versionNumber: 99,
      workspaceId: ids.wsA1,
    });
    try {
      const id = createSafeId<"pdfSigningSession">();
      const expiresAt = new Date(Date.now() + 2 * MINUTE_MS);
      const opened = await transactionScopedDb(testDb)(
        async (tx) =>
          await openPdfSigningSession({
            recordAuditEvent,
            now: new Date(),
            tx,
            values: {
              baseVersionId: stale,
              createdBy: ids.userA1,
              entityId: ids.entityA1,
              handoffExpiresAt: expiresAt,
              handoffTokenHash: hashPdfSigningToken(
                createPdfSigningToken({ userId: null }),
              ),
              id,
              propertyId: ids.filePropertyA1,
              tokenExpiresAt: expiresAt,
              workspaceId: ids.wsA1,
            },
          }),
      );

      expect(opened).toEqual({ status: "version-changed" });
      const rows = await testDb
        .select({ id: pdfSigningSessions.id })
        .from(pdfSigningSessions)
        .where(eq(pdfSigningSessions.id, id));
      expect(rows).toEqual([]);
    } finally {
      await testDb.delete(entityVersions).where(eq(entityVersions.id, stale));
    }
  });

  test("a new exchange replaces the person's own one stella desktop has not redeemed", async () => {
    await testDb
      .delete(pdfSigningSessions)
      .where(eq(pdfSigningSessions.workspaceId, ids.wsA1));
    const colleague = await openFor({ createdBy: ids.userA2 });
    const first = await openFor();
    const second = await openFor();
    expect([colleague, first, second].map(({ opened }) => opened)).toEqual([
      { status: "created" },
      { status: "created" },
      { status: "created" },
    ]);

    expect(recordedAuditEvents).toContainEqual(
      expect.objectContaining({
        changes: { status: { old: "open", new: "cancelled" } },
        metadata: { closeReason: "user_cancelled" },
        resourceId: first.id,
      }),
    );
    const open = await testDb
      .select({ id: pdfSigningSessions.id })
      .from(pdfSigningSessions)
      .where(
        and(
          eq(pdfSigningSessions.workspaceId, ids.wsA1),
          eq(pdfSigningSessions.status, "open"),
        ),
      );
    expect(open.map(({ id }) => id).toSorted()).toEqual(
      [colleague.id, second.id].toSorted(),
    );
    // The replaced deep link is dead; the newest one works.
    expect(await redeem(first.handoffToken)).toBeNull();
    expect(await redeem(second.handoffToken)).toMatchObject({
      sessionId: second.id,
    });
  });

  test("a lapsed exchange no longer blocks the next one", async () => {
    await testDb
      .delete(pdfSigningSessions)
      .where(eq(pdfSigningSessions.workspaceId, ids.wsA1));

    const first = await openFor();
    expect(first.opened).toEqual({ status: "created" });

    // While stella desktop has the first, a second click is refused, not forked.
    expect(await redeem(first.handoffToken)).toMatchObject({
      sessionId: first.id,
    });
    expect((await openFor()).opened).toEqual({ status: "in-progress" });

    // Past its TTL nothing swept it, yet the next attempt succeeds and the
    // dead one is closed with the reason the browser shows.
    const second = await openFor({ afterMs: 11 * MINUTE_MS });
    expect(second.opened).toEqual({ status: "created" });
    // The dead exchange's closing is recorded where it happens.
    expect(recordedAuditEvents).toContainEqual(
      expect.objectContaining({
        metadata: { closeReason: "expired" },
        resourceId: first.id,
      }),
    );
    const rows = await testDb
      .select({
        closeReason: pdfSigningSessions.closeReason,
        status: pdfSigningSessions.status,
      })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, first.id));
    expect(rows.at(0)).toEqual({ closeReason: "expired", status: "cancelled" });
  });
});

describe("storing phase 1's result", () => {
  const prepared = (certificate: number[], digestHex: string) => ({
    digestHex,
    keyType: "RSA" as const,
    placeholderSize: 16_384,
    signedAttributes: new Uint8Array([0x31, 0x00]),
    signerCertificateChain: [],
    signerCertificateDer: new Uint8Array(certificate),
    signingTime: new Date("2026-06-01T12:00:00.000Z"),
  });

  test("the first of two concurrent preparations wins and the second reads it back", async () => {
    const { sessionId } = await seedHandoff();

    const [first, second] = await Promise.all([
      transactionScopedDb(testDb)(
        async (tx) =>
          await storePreparedState({
            recordAuditEvent,
            sessionId,
            tx,
            values: prepared([1, 2, 3], "a".repeat(64)),
          }),
      ),
      transactionScopedDb(testDb)(
        async (tx) =>
          await storePreparedState({
            recordAuditEvent,
            sessionId,
            tx,
            values: prepared([1, 2, 3], "b".repeat(64)),
          }),
      ),
    ]);
    const statuses = [first.status, second.status].toSorted();
    expect(statuses).toEqual(["already-prepared", "stored"]);

    const rows = await testDb
      .select({ digestHex: pdfSigningSessions.digestHex })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    const winner = rows.at(0)?.digestHex;
    if (typeof winner !== "string") {
      throw new TypeError("Expected one preparation to be stored");
    }
    // The loser answers with the winner's digest, never its own.
    const loser = first.status === "stored" ? second : first;
    expect(loser).toEqual({ status: "already-prepared", digestHex: winner });
  });

  test("a different certificate cannot replace a stored preparation", async () => {
    const { sessionId } = await seedHandoff();
    await transactionScopedDb(testDb)(
      async (tx) =>
        await storePreparedState({
          recordAuditEvent,
          sessionId,
          tx,
          values: prepared([1, 2, 3], "a".repeat(64)),
        }),
    );

    expect(
      await transactionScopedDb(testDb)(
        async (tx) =>
          await storePreparedState({
            recordAuditEvent,
            sessionId,
            tx,
            values: prepared([9, 9, 9], "c".repeat(64)),
          }),
      ),
    ).toEqual({ status: "conflict" });
    const rows = await testDb
      .select({ digestHex: pdfSigningSessions.digestHex })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)?.digestHex).toBe("a".repeat(64));
  });
});

describe("pdf signing session row security", () => {
  /**
   * Row security is forced on the table, so its owner is held to the owner
   * policies. Runs as a non-superuser that owns the table, inside a
   * transaction rolled back at the end so the fixture keeps its owner.
   */
  const probe = async (
    role: "owner" | "application",
    run: (tx: Transaction) => Promise<void>,
  ): Promise<void> => {
    const rolledBack = new Error("roll back the probe");
    const outcome = await db
      .transaction(async (tx) => {
        if (role === "owner") {
          await tx.execute(sql`CREATE ROLE pdf_signing_owner_probe NOLOGIN`);
          await tx.execute(
            sql`ALTER TABLE pdf_signing_sessions OWNER TO pdf_signing_owner_probe`,
          );
          // The test database is pushed from the schema, which cannot say
          // "forced"; the migration does, and the policy baseline checks it.
          await tx.execute(
            sql`ALTER TABLE pdf_signing_sessions FORCE ROW LEVEL SECURITY`,
          );
          await tx.execute(sql`SET LOCAL ROLE pdf_signing_owner_probe`);
        } else {
          // No matter in scope: only an owner policy could show a row.
          await enterApplicationRoleWithoutMatters(tx);
        }
        await run(tx);
        throw rolledBack;
      })
      .catch((error: unknown) => error);
    if (outcome !== rolledBack) {
      throw outcome;
    }
  };

  test("lets the owner read and delete, never update or insert", async () => {
    const { sessionId } = await seedHandoff();

    await probe("owner", async (tx) => {
      const visible = await tx
        .select({ id: pdfSigningSessions.id })
        .from(pdfSigningSessions)
        .where(eq(pdfSigningSessions.id, sessionId));
      expect(visible).toHaveLength(1);

      const spend = async () =>
        await tx
          .update(pdfSigningSessions)
          .set({ handoffConsumedAt: new Date() })
          .where(eq(pdfSigningSessions.id, sessionId))
          .returning({ id: pdfSigningSessions.id });
      // Spending a handoff runs under the tenant's row policies now; the
      // owner updates nothing.
      expect(await spend()).toHaveLength(0);

      const deleted = await tx
        .delete(pdfSigningSessions)
        .where(eq(pdfSigningSessions.id, sessionId))
        .returning({ id: pdfSigningSessions.id });
      expect(deleted).toHaveLength(1);

      const handoffExpiresAt = new Date(Date.now() + MINUTE_MS);
      const inserted = await rejectionOf(
        tx.insert(pdfSigningSessions).values({
          baseVersionId: ids.entityVersionA1,
          createdBy: ids.userA1,
          entityId: ids.entityA1,
          handoffExpiresAt,
          handoffTokenHash: hashPdfSigningToken(
            createPdfSigningToken({ userId: null }),
          ),
          id: createSafeId<"pdfSigningSession">(),
          propertyId: ids.filePropertyA1,
          tokenExpiresAt: handoffExpiresAt,
          workspaceId: ids.wsA1,
        }),
      );
      expect(inserted).toBeInstanceOf(Error);
      expect(
        String(inserted instanceof Error ? inserted.cause : inserted),
      ).toMatch(/row-level security/u);
    });
  });

  test("gives the application role nothing through the owner policies", async () => {
    const { sessionId } = await seedHandoff();

    await probe("application", async (tx) => {
      const visible = await tx
        .select({ id: pdfSigningSessions.id })
        .from(pdfSigningSessions)
        .where(eq(pdfSigningSessions.id, sessionId));
      expect(visible).toHaveLength(0);
    });
  });
});

describe("pdf signing token scopes", () => {
  type ScopeRow = {
    organization_id: string;
    user_id: string;
    workspace_id: string;
  };

  /** Call a lookup as the application role, with no matter in scope. */
  const asApplicationRole = async (
    lookup: ReturnType<typeof sql>,
  ): Promise<ScopeRow[]> => {
    const rolledBack = new Error("roll back the lookup");
    let rows: ScopeRow[] = [];
    const outcome = await db
      .transaction(async (tx) => {
        await enterApplicationRoleWithoutMatters(tx);
        rows = executedRows(await tx.execute(lookup)).filter(
          (row): row is ScopeRow => typeof row === "object" && row !== null,
        );
        throw rolledBack;
      })
      .catch((error: unknown) => error);
    if (outcome !== rolledBack) {
      throw outcome;
    }
    return rows;
  };

  test("a handoff's scope answers only for its own open, unexpired token", async () => {
    const { handoffToken } = await seedHandoff();

    expect(
      await asApplicationRole(
        sql`SELECT * FROM pdf_signing_handoff_scope(${hashPdfSigningToken(handoffToken)})`,
      ),
    ).toEqual([
      {
        organization_id: ids.orgA,
        user_id: ids.userA1,
        workspace_id: ids.wsA1,
      },
    ]);
    // Another token, an empty one, or no token at all names nothing.
    for (const hash of [
      hashPdfSigningToken(createPdfSigningToken({ userId: null })),
      "",
      null,
    ]) {
      expect(
        await asApplicationRole(
          sql`SELECT * FROM pdf_signing_handoff_scope(${hash})`,
        ),
      ).toEqual([]);
    }

    const expired = await seedHandoff({
      handoffExpiresAt: new Date(Date.now() - MINUTE_MS),
    });
    expect(
      await asApplicationRole(
        sql`SELECT * FROM pdf_signing_handoff_scope(${hashPdfSigningToken(expired.handoffToken)})`,
      ),
    ).toEqual([]);
  });

  test("a session's scope needs both its id and its own session token", async () => {
    const mine = await seedHandoff();
    const theirs = await seedHandoff({ tenant: "b" });
    const redeemedMine = await redeemPdfSigningHandoff(
      mine.handoffToken,
      tokenDb,
      { identity: { userId: ids.userA1, organizationId: ids.orgA } },
    );
    const redeemedTheirs = await redeemPdfSigningHandoff(
      theirs.handoffToken,
      tokenDb,
      { identity: { userId: ids.userB1, organizationId: ids.orgB } },
    );
    const mineHash = hashPdfSigningToken(redeemedMine?.sessionToken ?? "");
    const theirsHash = hashPdfSigningToken(redeemedTheirs?.sessionToken ?? "");

    expect(
      await asApplicationRole(
        sql`SELECT * FROM pdf_signing_session_scope(${mine.sessionId}, ${mineHash})`,
      ),
    ).toHaveLength(1);
    // Another tenant's token cannot open this session, nor this token theirs.
    expect(
      await asApplicationRole(
        sql`SELECT * FROM pdf_signing_session_scope(${mine.sessionId}, ${theirsHash})`,
      ),
    ).toEqual([]);
    expect(
      await asApplicationRole(
        sql`SELECT * FROM pdf_signing_session_scope(${theirs.sessionId}, ${mineHash})`,
      ),
    ).toEqual([]);
    // Nothing to list with: a missing token matches no session.
    expect(
      await asApplicationRole(
        sql`SELECT * FROM pdf_signing_session_scope(${mine.sessionId}, ${null})`,
      ),
    ).toEqual([]);
  });

  test("the application role reads no session rows without a tenant scope", async () => {
    await seedHandoff();

    const rows = await asApplicationRole(
      sql`SELECT id AS organization_id, created_by AS user_id, workspace_id FROM pdf_signing_sessions`,
    );
    expect(rows).toEqual([]);
  });
});

test("PDF handoff failure acknowledges only its live unconsumed token", async () => {
  const now = new Date();
  const mine = await seedHandoff({
    handoffExpiresAt: new Date(now.getTime() + MINUTE_MS),
  });
  const theirs = await seedHandoff({
    tenant: "b",
    handoffExpiresAt: new Date(now.getTime() + MINUTE_MS),
  });
  const acknowledge = async (token: string) =>
    recordPdfSigningHandoffFailure({
      handoffToken: token,
      reason: DESKTOP_HANDOFF_FAILURE.accountRequired,
      db: tokenDb,
      now,
    });
  expect(await acknowledge(mine.handoffToken)).toBe(true);
  expect(await acknowledge(mine.handoffToken)).toBe(false);
  expect(await acknowledge(createPdfSigningToken({ userId: null }))).toBe(
    false,
  );
  const rows = await testDb
    .select({
      id: pdfSigningSessions.id,
      status: pdfSigningSessions.status,
      closeReason: pdfSigningSessions.closeReason,
      closedAt: pdfSigningSessions.closedAt,
    })
    .from(pdfSigningSessions)
    .where(inArray(pdfSigningSessions.id, [mine.sessionId, theirs.sessionId]));
  expect(rows.find((row) => row.id === mine.sessionId)).toEqual({
    id: mine.sessionId,
    status: "cancelled",
    closeReason: DESKTOP_HANDOFF_FAILURE.accountRequired,
    closedAt: now,
  });
  expect(rows.find((row) => row.id === theirs.sessionId)?.status).toBe("open");
  expect(
    await redeemPdfSigningHandoff(mine.handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    }),
  ).toBeNull();
  const expired = await seedHandoff({ handoffExpiresAt: now });
  expect(await acknowledge(expired.handoffToken)).toBe(false);
  const consumed = await seedHandoff();
  expect(
    await redeemPdfSigningHandoff(consumed.handoffToken, tokenDb, {
      identity: { userId: ids.userA1, organizationId: ids.orgA },
    }),
  ).not.toBeNull();
  expect(await acknowledge(consumed.handoffToken)).toBe(false);
});

test.each(["failure", "redemption"] as const)(
  "PDF handoff keeps the first terminal outcome: %s",
  async (first) => {
    const { handoffToken, sessionId } = await seedHandoff();
    const now = new Date();
    const fail = async () =>
      await recordPdfSigningHandoffFailure({
        handoffToken,
        reason: DESKTOP_HANDOFF_FAILURE.updateRequired,
        db: tokenDb,
        now,
      });
    const redeem = async () =>
      await redeemPdfSigningHandoff(handoffToken, tokenDb, {
        identity: { userId: ids.userA1, organizationId: ids.orgA },
      });
    if (first === "failure") {
      expect(await fail()).toBe(true);
      expect(await redeem()).toBeNull();
    } else {
      expect(await redeem()).not.toBeNull();
      expect(await fail()).toBe(false);
    }
    const rows = await testDb
      .select({
        consumedAt: pdfSigningSessions.handoffConsumedAt,
        status: pdfSigningSessions.status,
        closedAt: pdfSigningSessions.closedAt,
      })
      .from(pdfSigningSessions)
      .where(eq(pdfSigningSessions.id, sessionId));
    expect(rows.at(0)?.status).toBe(first === "failure" ? "cancelled" : "open");
    expect(rows.at(0)?.consumedAt === null).toBe(first === "failure");
    expect(rows.at(0)?.closedAt).toEqual(first === "failure" ? now : null);
  },
);
