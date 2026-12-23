import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  and,
  eq,
  inArray,
  isNull,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";
import { readFileSync } from "node:fs";

import { member, organization, user } from "@/api/db/auth-schema";
import { SETTING_ORGANIZATION_ID } from "@/api/db/rls";
import {
  chatThreads,
  clauses,
  contacts,
  CORRESPONDENCE_ERASURE_SETTING,
  CORRESPONDENCE_REVIEW_RESET_SETTING,
  correspondenceAllowedSenders,
  entities,
  entityDeletionCleanupRequests,
  expenses,
  featureEnrolments,
  fileComparisonUploads,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoicePayments,
  invoices,
  organizationGroupMembers,
  organizationGroups,
  organizationLetterheads,
  organizationSettings,
  outboundActions,
  playbookDefinitions,
  rateEntries,
  rateTables,
  savedSearches,
  sellerProfiles,
  systemAuditRuns,
  templates,
  timeEntries,
  workspaces,
} from "@/api/db/schema";
import { createContactHandler } from "@/api/handlers/contacts/create";
import { createWorkspaceHandler } from "@/api/handlers/workspaces/create";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import type { CreateEntityFromBufferDependencies } from "@/api/lib/entities/create-from-buffer";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { ReviewOrganizationConfig } from "@/api/lib/review-organization/config";
import { reviewOrganizationConfigFrom } from "@/api/lib/review-organization/config";
import {
  resetReviewOrganization,
  REVIEW_RESET_REFUSAL,
} from "@/api/lib/review-organization/reset";
import type {
  ReviewResetDependencies,
  ReviewResetRefusalReason,
} from "@/api/lib/review-organization/reset";
import { sweepReviewOrganization } from "@/api/lib/review-organization/reset-scope";
import {
  SAMPLE_CONTACTS,
  SAMPLE_COUNTS,
  SAMPLE_MATTERS,
} from "@/api/lib/review-organization/sample-data";
import { seedReviewOrganization } from "@/api/lib/review-organization/seed";
import type { ReviewSeedActor } from "@/api/lib/review-organization/seed-common";
import { reviewSampleId } from "@/api/lib/review-organization/seed-common";
import {
  createRootMembershipSafeDb,
  createRootMembershipScopedDb,
} from "@/api/lib/root-scoped-db";
import { createSchedulerTaskRegistry } from "@/api/lib/scheduler/registry";
import {
  createResetReviewOrganizationTask,
  RESET_REVIEW_ORGANIZATION_TASK,
} from "@/api/lib/scheduler/tasks/review-organization-reset";
import type {
  SchedulerDb,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { ISSUABLE_SELLER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

type SampleKind = keyof typeof SAMPLE_COUNTS;

// Stored documents skip extraction and derivative queues: the test proves
// what lands in the database and the object store, not the workers after it.
const documentDependencies: CreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated: () => {},
  enqueueImageThumbnailOrMarkFailed: async () => {},
  enqueuePdfDerivativeOrMarkFailed: async () => {},
  processExtraction: async () => {},
  enqueueEntitySearchRepairs,
  flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  requestNativeExtractionRun: async () => null,
};

const resetDependencies: ReviewResetDependencies = {
  flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  seed: { documents: documentDependencies },
  workspaceDeletion: { enqueueCleanup: async () => {} },
};

let testDb: TestDatabase;
let fakeS3: FakeS3;

const REVIEW_EMAIL = `review-${Bun.randomUUIDv7()}@example.test`;
const OTHER_EMAIL = `colleague-${Bun.randomUUIDv7()}@example.test`;
const DEMO_EMAIL = `demo-${Bun.randomUUIDv7()}@example.test`;

type Fixture = {
  reviewUserId: SafeId<"user">;
  otherUserId: SafeId<"user">;
  reviewOrgId: SafeId<"organization">;
  sharedOrgId: SafeId<"organization">;
  foreignOrgId: SafeId<"organization">;
  demoOrgId: SafeId<"organization">;
  foreignWorkspaceId: SafeId<"workspace">;
  foreignContactId: SafeId<"contact">;
};
let fixture: Fixture;

const insertUser = async (email: string) => {
  const id = mintAuthProviderId<"user">();
  await testDb.insert(user).values({
    id,
    name: email,
    email,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
};

const insertOrganization = async (
  name: string,
  members: readonly SafeId<"user">[],
) => {
  const id = mintAuthProviderId<"organization">();
  await testDb.insert(organization).values({
    id,
    name,
    slug: `review-test-${id}`,
    createdAt: new Date(),
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId: id,
    now: new Date(),
  });
  if (members.length > 0) {
    await testDb.insert(member).values(
      members.map((userId) => ({
        id: Bun.randomUUIDv7(),
        organizationId: id,
        userId,
        role: "owner",
        createdAt: new Date(),
      })),
    );
  }
  return id;
};

const config = (
  organizationId: string,
  overrides: Record<string, string> = {},
): ReviewOrganizationConfig =>
  reviewOrganizationConfigFrom({
    APP_REVIEW_ACCOUNT_EMAIL: REVIEW_EMAIL,
    APP_REVIEW_ORGANIZATION_ID: organizationId,
    DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
    DEMO_ACCOUNT_ORGANIZATION_ID: fixture.demoOrgId,
    ...overrides,
  }) ?? panic("Expected a complete review configuration");

const rlsDatabase = () => applicationRoleDatabase(testDb);
const ownerDb = () => asTestRaw<SchedulerDb>(testDb);

const actorFor = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): ReviewSeedActor => ({
  organizationId,
  userId,
  userEmail: REVIEW_EMAIL,
  memberAuthority: sessionMemberRole("owner"),
  safeDb: createRootMembershipSafeDb({ organizationId, userId }, rlsDatabase()),
  scopedDb: createRootMembershipScopedDb(
    { organizationId, userId },
    rlsDatabase(),
  ),
  cancelled: () => undefined,
  recorderFor: (workspaceId) =>
    createBackgroundAuditRecorder({
      organizationId,
      workspaceId,
      userId,
      execution: {
        performer: { type: "service", id: "review-test", name: null },
        trigger: { type: "direct" },
      },
    }),
});

/** Rows of each seeded kind the organization holds now. */
const countRows = async (
  organizationId: SafeId<"organization">,
): Promise<Record<SampleKind, number>> => {
  const matterIds = testDb
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId));
  const [
    contactCount,
    matterCount,
    documentCount,
    taskCount,
    timeEntryCount,
    clauseCount,
    templateCount,
    playbookCount,
    rateTableCount,
    rateEntryCount,
  ] = await Promise.all([
    testDb.$count(contacts, eq(contacts.organizationId, organizationId)),
    testDb.$count(workspaces, eq(workspaces.organizationId, organizationId)),
    testDb.$count(
      entities,
      and(
        eq(entities.kind, "document"),
        // The seeded matters are the organization's only matters.
        inArray(entities.workspaceId, matterIds),
      ),
    ),
    testDb.$count(
      entities,
      and(eq(entities.kind, "task"), inArray(entities.workspaceId, matterIds)),
    ),
    testDb.$count(timeEntries, eq(timeEntries.organizationId, organizationId)),
    testDb.$count(clauses, eq(clauses.organizationId, organizationId)),
    testDb.$count(templates, eq(templates.organizationId, organizationId)),
    testDb.$count(
      playbookDefinitions,
      eq(playbookDefinitions.organizationId, organizationId),
    ),
    testDb.$count(
      rateTables,
      and(
        eq(rateTables.organizationId, organizationId),
        eq(rateTables.isDefault, true),
      ),
    ),
    testDb.$count(
      rateEntries,
      and(
        inArray(rateEntries.workspaceId, matterIds),
        isNull(rateEntries.userId),
        isNull(rateEntries.role),
      ),
    ),
  ]);
  return {
    rateTables: rateTableCount,
    rateEntries: rateEntryCount,
    contacts: contactCount,
    matters: matterCount,
    documents: documentCount,
    tasks: taskCount,
    timeEntries: timeEntryCount,
    clauses: clauseCount,
    templates: templateCount,
    playbooks: playbookCount,
  };
};

beforeAll(async () => {
  testDb = await getTestDb();
  fakeS3 = startFakeS3();
  const reviewUserId = await insertUser(REVIEW_EMAIL);
  const otherUserId = await insertUser(OTHER_EMAIL);
  const demoUserId = await insertUser(DEMO_EMAIL);
  const reviewOrgId = await insertOrganization("Review", [reviewUserId]);
  const sharedOrgId = await insertOrganization("Shared", [
    reviewUserId,
    otherUserId,
  ]);
  const foreignOrgId = await insertOrganization("Foreign", [otherUserId]);
  const demoOrgId = await insertOrganization("Demo", [
    reviewUserId,
    demoUserId,
  ]);
  fixture = {
    reviewUserId,
    otherUserId,
    reviewOrgId,
    sharedOrgId,
    foreignOrgId,
    demoOrgId,
    foreignWorkspaceId: createSafeId<"workspace">(),
    foreignContactId: createSafeId<"contact">(),
  };

  // A real member's data in another organization, which no reset may touch.
  const foreign = actorFor(foreignOrgId, otherUserId);
  const contact = await Result.gen(() =>
    createContactHandler({
      safeDb: foreign.safeDb,
      organizationId: foreignOrgId,
      userId: otherUserId,
      recordAuditEvent: foreign.recorderFor(null),
      body: {
        type: "organization",
        displayName: "Foreign client",
        organizationName: "Foreign client",
      },
    }),
  );
  expect(Result.isOk(contact)).toBe(true);
  if (Result.isOk(contact)) {
    fixture.foreignContactId = contact.value.id;
  }
  const matter = await Result.gen(() =>
    createWorkspaceHandler({
      userEmail: OTHER_EMAIL,
      safeDb: foreign.safeDb,
      organizationId: foreignOrgId,
      userId: otherUserId,
      recordAuditEvent: foreign.recorderFor(null),
      workspaceId: fixture.foreignWorkspaceId,
      body: {
        name: "Foreign matter",
        filePropertyName: "File",
        clientId: fixture.foreignContactId,
      },
    }),
  );
  expect(Result.isOk(matter)).toBe(true);
});

afterAll(async () => {
  fakeS3.stop();
  await releaseTestDb();
});

describe("review organization configuration", () => {
  test("is absent unless both the account and the organization are set", () => {
    expect(reviewOrganizationConfigFrom({})).toBeNull();
    expect(
      reviewOrganizationConfigFrom({ APP_REVIEW_ACCOUNT_EMAIL: REVIEW_EMAIL }),
    ).toBeNull();
    expect(
      reviewOrganizationConfigFrom({ APP_REVIEW_ORGANIZATION_ID: "org_1" }),
    ).toBeNull();
    expect(
      reviewOrganizationConfigFrom({
        APP_REVIEW_ACCOUNT_EMAIL: "not an email",
        APP_REVIEW_ORGANIZATION_ID: "org_1",
      }),
    ).toBeNull();
  });
});

describe("review organization reset refusals", () => {
  const expectRefusal = async (
    target: ReviewOrganizationConfig | null,
    reason: ReviewResetRefusalReason,
  ) => {
    const outcome = await resetReviewOrganization({
      config: target,
      db: ownerDb(),
      rlsDatabase: rlsDatabase(),
      runId: Bun.randomUUIDv7(),
      signal: new AbortController().signal,
      dependencies: resetDependencies,
    });
    expect(
      outcome.match({ ok: () => null, err: (error) => error.reason }),
    ).toBe(reason);
  };

  test("refuses when no review organization is configured", async () => {
    await expectRefusal(null, REVIEW_RESET_REFUSAL.unconfigured);
  });

  test("refuses the demo organization even when the account is its member", async () => {
    await expectRefusal(
      config(fixture.demoOrgId),
      REVIEW_RESET_REFUSAL.demoOrganization,
    );
  });

  test("refuses when the review account is the demo account", async () => {
    await expectRefusal(
      config(fixture.reviewOrgId, { DEMO_ACCOUNT_EMAIL: REVIEW_EMAIL }),
      REVIEW_RESET_REFUSAL.demoAccount,
    );
  });

  test("refuses an organization with any other member", async () => {
    await expectRefusal(
      config(fixture.sharedOrgId),
      REVIEW_RESET_REFUSAL.otherMembers,
    );
  });

  test("refuses an organization the review account does not belong to", async () => {
    await expectRefusal(
      config(fixture.foreignOrgId),
      REVIEW_RESET_REFUSAL.accountNotMember,
    );
    const foreignMatter = await testDb.$count(
      workspaces,
      eq(workspaces.id, fixture.foreignWorkspaceId),
    );
    expect(foreignMatter).toBe(1);
  });

  test("refuses an organization that does not exist", async () => {
    await expectRefusal(
      config(mintAuthProviderId<"organization">()),
      REVIEW_RESET_REFUSAL.organizationMissing,
    );
  });

  test("refuses when the review account does not exist", async () => {
    await expectRefusal(
      config(fixture.reviewOrgId, {
        APP_REVIEW_ACCOUNT_EMAIL: `missing-${Bun.randomUUIDv7()}@example.test`,
      }),
      REVIEW_RESET_REFUSAL.accountMissing,
    );
  });
});

describe("review organization sender reset", () => {
  test.each([
    { policySource: "schema", sweep: "legacy" },
    { policySource: "migration", sweep: "legacy" },
    { policySource: "schema", sweep: "context" },
    { policySource: "migration", sweep: "context" },
  ] as const)(
    "the $sweep owner sweep clears only the reset organization's sender approvals ($policySource)",
    async ({ policySource, sweep }) => {
      const outcome = await Result.tryPromise({
        try: async () =>
          await testDb.transaction(async (tx) => {
            const senderId = createSafeId<"correspondenceAllowedSender">();
            const foreignSenderId =
              createSafeId<"correspondenceAllowedSender">();
            await tx.insert(correspondenceAllowedSenders).values([
              {
                id: senderId,
                organizationId: fixture.reviewOrgId,
                address: `${senderId}@example.test`,
                kind: "verified_alias",
                scope: "organization",
                ownerUserId: fixture.reviewUserId,
              },
              {
                id: foreignSenderId,
                organizationId: fixture.foreignOrgId,
                address: `${foreignSenderId}@example.test`,
                kind: "verified_alias",
                scope: "organization",
                ownerUserId: fixture.otherUserId,
              },
            ]);
            await tx.execute(
              sql`CREATE ROLE correspondence_reset_owner_probe NOLOGIN NOSUPERUSER NOBYPASSRLS`,
            );
            await tx.execute(
              sql`GRANT USAGE ON SCHEMA public TO correspondence_reset_owner_probe`,
            );
            await tx.execute(
              sql`GRANT SELECT, DELETE ON ALL TABLES IN SCHEMA public TO correspondence_reset_owner_probe`,
            );
            await tx.execute(
              sql`ALTER TABLE correspondence_allowed_senders OWNER TO correspondence_reset_owner_probe`,
            );
            await tx.execute(
              sql`ALTER TABLE correspondence_allowed_senders FORCE ROW LEVEL SECURITY`,
            );
            if (policySource === "migration") {
              await tx.execute(
                sql`DROP POLICY correspondence_allowed_senders_owner_review_reset_delete ON correspondence_allowed_senders`,
              );
              await tx.execute(
                sql`DROP POLICY correspondence_allowed_senders_owner_lifecycle_lookup ON correspondence_allowed_senders`,
              );
              const statements = readFileSync(
                new URL(
                  "../../../drizzle/20261005120900_correspondence_sender_lookup_scope/migration.sql",
                  import.meta.url,
                ),
                "utf-8",
              ).split("--> statement-breakpoint");
              for (const statement of statements) {
                await tx.execute(sql.raw(statement));
              }
            }
            await tx.execute(
              sql`GRANT stella TO correspondence_reset_owner_probe`,
            );
            await tx.execute(sql`SELECT
              set_config(${SETTING_ORGANIZATION_ID}, '', true),
              set_config(${CORRESPONDENCE_ERASURE_SETTING.userId}, '', true),
              set_config(${CORRESPONDENCE_REVIEW_RESET_SETTING.organizationId}, '', true)
            `);
            await tx.execute(
              sql`SET LOCAL ROLE correspondence_reset_owner_probe`,
            );
            const senders = async () =>
              await tx
                .select({ id: correspondenceAllowedSenders.id })
                .from(correspondenceAllowedSenders);
            expect(await senders()).toHaveLength(2);
            expect(
              await tx
                .delete(correspondenceAllowedSenders)
                .where(
                  eq(
                    correspondenceAllowedSenders.organizationId,
                    fixture.reviewOrgId,
                  ),
                )
                .returning({ id: correspondenceAllowedSenders.id }),
            ).toEqual([]);
            await tx.execute(
              sql`SELECT set_config(${CORRESPONDENCE_REVIEW_RESET_SETTING.organizationId}, ${fixture.reviewOrgId}, true)`,
            );
            expect(await senders()).toHaveLength(2);
            expect(
              await tx
                .delete(correspondenceAllowedSenders)
                .where(eq(correspondenceAllowedSenders.id, foreignSenderId))
                .returning({ id: correspondenceAllowedSenders.id }),
            ).toEqual([]);
            await tx.execute(
              sql`SELECT set_config(${CORRESPONDENCE_REVIEW_RESET_SETTING.organizationId}, '', true)`,
            );
            if (sweep === "legacy") {
              // Isolate the legacy owner's SELECT dependency from tenant SELECT;
              // retain the tenant DELETE grant and its organization predicate.
              await tx.execute(
                sql`DROP POLICY organization_select ON correspondence_allowed_senders`,
              );
              await tx.execute(
                sql`SELECT set_config(${SETTING_ORGANIZATION_ID}, ${fixture.reviewOrgId}, true)`,
              );
              const removed = await tx.execute(
                sql`WITH removed AS (DELETE FROM correspondence_allowed_senders WHERE organization_id = ${fixture.reviewOrgId} RETURNING 1) SELECT count(*)::int AS n FROM removed`,
              );
              expect(executedRows(removed)).toEqual([{ n: 1 }]);
            } else {
              const removed = await sweepReviewOrganization(
                testTransaction(tx),
                fixture.reviewOrgId,
                fixture.reviewUserId,
              );
              expect(removed.get("correspondence_allowed_senders")).toBe(1);
            }
            expect(await senders()).toEqual([{ id: foreignSenderId }]);
            const context = await tx.execute(
              sql`SELECT current_setting(${CORRESPONDENCE_REVIEW_RESET_SETTING.organizationId}, true) AS organization_id`,
            );
            expect(executedRows(context)).toEqual([{ organization_id: "" }]);
            await tx.execute(sql`RESET ROLE`);
            expect(await senders()).toEqual([{ id: foreignSenderId }]);
            tx.rollback();
          }),
        catch: (cause) => cause,
      });
      expect(outcome).toMatchObject({
        error: expect.any(TransactionRollbackError),
      });
    },
  );
});

describe("review organization seed and reset", () => {
  beforeEach(async () => {
    // Start each case from an empty review organization.
    const outcome = await resetReviewOrganization({
      config: config(fixture.reviewOrgId),
      db: ownerDb(),
      rlsDatabase: rlsDatabase(),
      runId: Bun.randomUUIDv7(),
      signal: new AbortController().signal,
      dependencies: resetDependencies,
    });
    expect(Result.isOk(outcome)).toBe(true);
  });

  test("a second seed writes nothing and the organization holds every sample kind once", async () => {
    const actor = actorFor(fixture.reviewOrgId, fixture.reviewUserId);
    const again = (
      await seedReviewOrganization(actor, { documents: documentDependencies })
    ).unwrap("Expected the second seed to succeed");
    const kinds: readonly SampleKind[] = [
      "contacts",
      "matters",
      "documents",
      "tasks",
      "timeEntries",
      "clauses",
      "templates",
      "playbooks",
      "rateTables",
      "rateEntries",
    ];
    for (const kind of kinds) {
      expect({ kind, ...again[kind] }).toEqual({
        kind,
        created: 0,
        existing: SAMPLE_COUNTS[kind],
      });
    }
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
    // Time billing is on for the account wherever the deployment offers it,
    // and every sample entry is billable at the sample rate.
    expect(again.enrolments.created).toBe(0);
    expect(
      await testDb.$count(
        featureEnrolments,
        and(
          eq(featureEnrolments.organizationId, fixture.reviewOrgId),
          eq(featureEnrolments.userId, fixture.reviewUserId),
          eq(featureEnrolments.featureId, "time-billing"),
        ),
      ),
    ).toBe(isDeploymentFeatureEnabled("FEATURE_TIME_BILLING") ? 1 : 0);
    expect(
      await testDb.$count(
        timeEntries,
        and(
          eq(timeEntries.organizationId, fixture.reviewOrgId),
          eq(timeEntries.billable, true),
        ),
      ),
    ).toBe(SAMPLE_COUNTS.timeEntries);
  });

  test("a renamed sample contact keeps its identity and matter client reference", async () => {
    const sampleContact = SAMPLE_CONTACTS.at(0) ?? panic("Expected a contact");
    const sampleMatter =
      SAMPLE_MATTERS.find(({ clientKey }) => clientKey === sampleContact.key) ??
      panic("Expected a matter for the contact");
    const contactId = reviewSampleId<"contact">(
      fixture.reviewOrgId,
      `contact:${sampleContact.key}`,
    );
    const matterId = reviewSampleId<"workspace">(
      fixture.reviewOrgId,
      `matter:${sampleMatter.key}`,
    );

    await testDb
      .update(contacts)
      .set({ displayName: "Renamed sample contact" })
      .where(eq(contacts.id, contactId));

    const again = (
      await seedReviewOrganization(
        actorFor(fixture.reviewOrgId, fixture.reviewUserId),
        { documents: documentDependencies },
      )
    ).unwrap("Expected the second seed to succeed");

    expect(again.contacts).toEqual({
      created: 0,
      existing: SAMPLE_COUNTS.contacts,
    });
    expect(
      await testDb.$count(
        contacts,
        eq(contacts.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(SAMPLE_COUNTS.contacts);
    expect(
      await testDb
        .select({ clientId: workspaces.clientId })
        .from(workspaces)
        .where(eq(workspaces.id, matterId)),
    ).toEqual([{ clientId: contactId }]);
  });

  test("a seed resumes a default rate table that has no fallback rate", async () => {
    const matterIds = testDb
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.organizationId, fixture.reviewOrgId));
    await testDb
      .delete(rateEntries)
      .where(inArray(rateEntries.workspaceId, matterIds));
    const resumed = (
      await seedReviewOrganization(
        actorFor(fixture.reviewOrgId, fixture.reviewUserId),
        { documents: documentDependencies },
      )
    ).unwrap("Expected the resumed seed to succeed");
    expect(resumed.rateTables).toEqual({
      created: 0,
      existing: SAMPLE_COUNTS.rateTables,
    });
    expect(resumed.rateEntries).toEqual({
      created: SAMPLE_COUNTS.rateEntries,
      existing: 0,
    });
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
  });

  test("a matter created before the sweep takes its lock stops the sweep and keeps its storage", async () => {
    const lateMatterId = createSafeId<"workspace">();
    try {
      const outcome = await resetReviewOrganization({
        config: config(fixture.reviewOrgId),
        db: ownerDb(),
        rlsDatabase: rlsDatabase(),
        runId: Bun.randomUUIDv7(),
        signal: new AbortController().signal,
        dependencies: {
          ...resetDependencies,
          beforeSweep: async () => {
            await testDb.insert(workspaces).values({
              id: lateMatterId,
              organizationId: fixture.reviewOrgId,
              name: "Late matter",
              reference: "LATE-1",
            });
            await testDb.insert(savedSearches).values({
              organizationId: fixture.reviewOrgId,
              userId: fixture.reviewUserId,
              name: "Kept by the stopped sweep",
              criteria: asTestRaw<typeof savedSearches.$inferInsert.criteria>({
                version: 1,
              }),
            });
          },
        },
      });
      const report = outcome.unwrap("Expected the reset to report");
      expect(report.failures.map(({ kind }) => kind)).toContain("sweep");
      expect(report.swept.size).toBe(0);
      // The storage census never ran for it: the matter is not sealed.
      const late = await testDb
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, lateMatterId));
      expect(late).toEqual([{ status: "active" }]);
      expect(
        await testDb.$count(
          savedSearches,
          eq(savedSearches.organizationId, fixture.reviewOrgId),
        ),
      ).toBe(1);
    } finally {
      await testDb.delete(workspaces).where(eq(workspaces.id, lateMatterId));
      await testDb
        .delete(savedSearches)
        .where(eq(savedSearches.organizationId, fixture.reviewOrgId));
    }
  });

  test.each(["before the sweep", "under the sweep's lock"] as const)(
    "a cancellation %s keeps organization content and records no teardown",
    async (moment) => {
      const controller = new AbortController();
      let sweepStarted = false;
      let requestsBeforeSweep = 0;
      try {
        await resetReviewOrganization({
          config: config(fixture.reviewOrgId),
          db: ownerDb(),
          rlsDatabase: rlsDatabase(),
          runId: Bun.randomUUIDv7(),
          signal: controller.signal,
          dependencies: {
            ...resetDependencies,
            beforeSweep: async () => {
              // The matters are gone by now; leave organization-level content
              // for the sweep to (not) take.
              await testDb.insert(savedSearches).values({
                organizationId: fixture.reviewOrgId,
                userId: fixture.reviewUserId,
                name: "Kept by the cancelled sweep",
                criteria: asTestRaw<typeof savedSearches.$inferInsert.criteria>(
                  { version: 1 },
                ),
              });
              // Stored organization-level content the storage census would
              // record for erasure.
              await testDb.insert(fileComparisonUploads).values({
                organizationId: fixture.reviewOrgId,
                userId: fixture.reviewUserId,
                kind: "redline",
                declaredName: "Kept redline.docx",
                declaredSize: 1,
                expiresAt: new Date(Date.now() + 3_600_000),
              });
              requestsBeforeSweep = await testDb.$count(
                entityDeletionCleanupRequests,
                eq(
                  entityDeletionCleanupRequests.organizationId,
                  fixture.reviewOrgId,
                ),
              );
              sweepStarted = true;
              if (moment === "before the sweep") {
                controller.abort();
              }
            },
            afterFenceCheck: async () => {
              if (sweepStarted && moment === "under the sweep's lock") {
                controller.abort();
              }
            },
          },
        });
        expect(sweepStarted).toBe(true);
        expect(
          await testDb.$count(
            savedSearches,
            eq(savedSearches.organizationId, fixture.reviewOrgId),
          ),
        ).toBe(1);
        expect(
          await testDb.$count(
            entityDeletionCleanupRequests,
            eq(
              entityDeletionCleanupRequests.organizationId,
              fixture.reviewOrgId,
            ),
          ),
        ).toBe(requestsBeforeSweep);
        expect(
          await testDb.$count(
            fileComparisonUploads,
            eq(fileComparisonUploads.organizationId, fixture.reviewOrgId),
          ),
        ).toBe(1);
      } finally {
        await testDb
          .delete(savedSearches)
          .where(eq(savedSearches.organizationId, fixture.reviewOrgId));
        await testDb
          .delete(fileComparisonUploads)
          .where(eq(fileComparisonUploads.organizationId, fixture.reviewOrgId));
      }
    },
  );

  test("a cancellation during the seed stops before the next sample item, and the next run completes it", async () => {
    const controller = new AbortController();
    const abortOnFirstDocument: CreateEntityFromBufferDependencies = {
      ...documentDependencies,
      processExtraction: async () => {
        controller.abort();
      },
    };
    const outcome = await resetReviewOrganization({
      config: config(fixture.reviewOrgId),
      db: ownerDb(),
      rlsDatabase: rlsDatabase(),
      runId: Bun.randomUUIDv7(),
      signal: controller.signal,
      dependencies: {
        ...resetDependencies,
        seed: { documents: abortOnFirstDocument },
      },
    });
    const report = outcome.unwrap("Expected the reset to report");
    expect(Result.isError(report.seed)).toBe(true);
    expect(await countRows(fixture.reviewOrgId)).toEqual({
      contacts: SAMPLE_COUNTS.contacts,
      matters: 1,
      documents: 1,
      tasks: 0,
      timeEntries: 0,
      clauses: 0,
      templates: 0,
      playbooks: 0,
      rateTables: 0,
      rateEntries: 0,
    });

    // The next run picks up where the cancelled seed stopped.
    const resumed = (
      await seedReviewOrganization(
        actorFor(fixture.reviewOrgId, fixture.reviewUserId),
        { documents: documentDependencies },
      )
    ).unwrap("Expected the resumed seed to succeed");
    expect(resumed.documents.existing).toBe(1);
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
  });

  test("a member who joins after the target is proved stops the reset before any delete", async () => {
    const before = await countRows(fixture.reviewOrgId);
    const joinedId = Bun.randomUUIDv7();
    try {
      const outcome = await resetReviewOrganization({
        config: config(fixture.reviewOrgId),
        db: ownerDb(),
        rlsDatabase: rlsDatabase(),
        runId: Bun.randomUUIDv7(),
        signal: new AbortController().signal,
        dependencies: {
          ...resetDependencies,
          // The auth layer's membership hooks refuse this join on every auth
          // path; the reset defends itself below them, so the row is written
          // directly, as only a data-layer write could.
          afterTargetResolved: async () => {
            await testDb.insert(member).values({
              id: joinedId,
              organizationId: fixture.reviewOrgId,
              userId: fixture.otherUserId,
              role: "member",
              createdAt: new Date(),
            });
          },
        },
      });
      expect(
        outcome.match({ ok: () => null, err: (error) => error.reason }),
      ).toBe(REVIEW_RESET_REFUSAL.otherMembers);
      expect(await countRows(fixture.reviewOrgId)).toEqual(before);
    } finally {
      await testDb.delete(member).where(eq(member.id, joinedId));
    }
  });

  test("reset removes what the reviewer added, reseeds, and leaves other organizations alone", async () => {
    const actor = actorFor(fixture.reviewOrgId, fixture.reviewUserId);
    const groupId = createSafeId<"organizationGroup">();
    await testDb.insert(organizationGroups).values({
      id: groupId,
      organizationId: fixture.reviewOrgId,
      name: "Review team",
      nameKey: "review team",
      createdBy: fixture.reviewUserId,
    });
    await testDb.insert(organizationGroupMembers).values({
      groupId,
      organizationId: fixture.reviewOrgId,
      userId: fixture.reviewUserId,
      addedBy: fixture.reviewUserId,
    });
    let extraContactId = createSafeId<"contact">();
    const extraMatterId = createSafeId<"workspace">();
    const contact = await Result.gen(() =>
      createContactHandler({
        safeDb: actor.safeDb,
        organizationId: fixture.reviewOrgId,
        userId: fixture.reviewUserId,
        recordAuditEvent: actor.recorderFor(null),
        body: {
          type: "person",
          displayName: "Added by reviewer",
          firstName: "Added",
          lastName: "Reviewer",
        },
      }),
    );
    expect(Result.isOk(contact)).toBe(true);
    if (Result.isOk(contact)) {
      extraContactId = contact.value.id;
    }
    const matter = await Result.gen(() =>
      createWorkspaceHandler({
        userEmail: REVIEW_EMAIL,
        safeDb: actor.safeDb,
        organizationId: fixture.reviewOrgId,
        userId: fixture.reviewUserId,
        recordAuditEvent: actor.recorderFor(null),
        workspaceId: extraMatterId,
        body: {
          name: "Reviewer matter",
          filePropertyName: "File",
        },
      }),
    );
    expect(Result.isOk(matter)).toBe(true);
    await testDb
      .update(workspaces)
      .set({ status: "archived" })
      .where(eq(workspaces.id, extraMatterId));
    // Rows no per-kind delete names: the sweep must take them too, while the
    // kept organization settings stay.
    const extraThreadId = createSafeId<"chatThread">();
    await testDb.insert(chatThreads).values({
      id: extraThreadId,
      organizationId: fixture.reviewOrgId,
      userId: fixture.reviewUserId,
      title: "Reviewer chat",
    });
    await testDb.insert(savedSearches).values({
      organizationId: fixture.reviewOrgId,
      userId: fixture.reviewUserId,
      name: "Reviewer search",
      criteria: asTestRaw<typeof savedSearches.$inferInsert.criteria>({
        version: 1,
      }),
    });
    const letterheadId = Bun.randomUUIDv7();
    const revision = Bun.randomUUIDv7();
    const stationery = await actor.safeDb(async (tx) => {
      await tx.insert(organizationLetterheads).values({
        id: letterheadId,
        organizationId: fixture.reviewOrgId,
        name: "Review letterhead",
        docx: Buffer.from("named"),
      });
      const design = {
        id: Bun.randomUUIDv7(),
        name: "Review design",
        isDefault: true,
        options: {
          stationery: { type: "named", id: letterheadId },
          body: "blank",
          styleSetId: null,
          cover: false,
          annex: false,
          contents: false,
        },
      } as const;
      const settings = {
        letterheadDocx: Buffer.from("default"),
        letterheadRevision: revision,
        savedDesigns: [design],
      };
      await tx
        .insert(organizationSettings)
        .values({ organizationId: fixture.reviewOrgId, ...settings })
        .onConflictDoUpdate({
          target: organizationSettings.organizationId,
          set: settings,
        });
    });
    stationery.unwrap("Expected review stationery to be stored");
    // Billing records a matter deletion refuses: the reset clears them before
    // the matters, so they never hold one back.
    const [workItem] = await testDb
      .select({ id: entities.id, workspaceId: entities.workspaceId })
      .from(entities)
      .innerJoin(workspaces, eq(workspaces.id, entities.workspaceId))
      .where(eq(workspaces.organizationId, fixture.reviewOrgId))
      .limit(1);
    if (workItem === undefined) {
      panic("The seeded review organization has a matter document");
    }
    await testDb.insert(expenses).values({
      id: createSafeId<"expense">(),
      organizationId: fixture.reviewOrgId,
      workspaceId: workItem.workspaceId,
      userId: fixture.reviewUserId,
      matterId: workItem.id,
      dateIncurred: "2026-08-30",
      amount: cents(2500),
      currency: "EUR",
      category: "filing_fee",
      description: "Reviewer expense",
    });
    // A line that still bills an entry refuses the entry's deletion, so the
    // reset must take the invoice and its lines first.
    const billedEntryId = createSafeId<"timeEntry">();
    await testDb.insert(timeEntries).values({
      id: billedEntryId,
      organizationId: fixture.reviewOrgId,
      workspaceId: workItem.workspaceId,
      userId: fixture.reviewUserId,
      dateWorked: "2026-08-30",
      timezoneId: "Europe/Prague",
      durationMinutes: 60,
      billedMinutes: 60,
      rateAtEntry: cents(100),
      currency: "EUR",
      narrative: "Billed reviewer work",
      status: "billed",
    });
    const reviewerInvoiceId = createSafeId<"invoice">();
    await testDb.insert(invoices).values({
      id: reviewerInvoiceId,
      organizationId: fixture.reviewOrgId,
      workspaceId: workItem.workspaceId,
      invoiceNumber: `REVIEW-${reviewerInvoiceId}`,
      invoiceDate: "2026-10-01",
      currency: "EUR",
      status: INVOICE_STATUS.DRAFT,
    });
    await testDb.insert(invoiceLines).values({
      id: createSafeId<"invoiceLine">(),
      organizationId: fixture.reviewOrgId,
      workspaceId: workItem.workspaceId,
      invoiceId: reviewerInvoiceId,
      position: 0,
      description: "Reviewer services",
      quantity: "1.0000",
      unit: "h",
      unitPrice: cents(100),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(100),
      vatAmount: cents(21),
      grossAmount: cents(121),
      source: "time_entry",
      timeEntryId: billedEntryId,
    });
    const timeEntriesBefore = await testDb.$count(
      timeEntries,
      eq(timeEntries.organizationId, fixture.reviewOrgId),
    );

    const outcome = await resetReviewOrganization({
      config: config(fixture.reviewOrgId),
      db: ownerDb(),
      rlsDatabase: rlsDatabase(),
      runId: Bun.randomUUIDv7(),
      signal: new AbortController().signal,
      dependencies: resetDependencies,
    });
    const report = outcome.unwrap("Expected the reset to run");
    expect(report.failures).toEqual([]);
    expect(report.deleted).toEqual({
      matters: SAMPLE_COUNTS.matters + 1,
      contacts: SAMPLE_COUNTS.contacts + 1,
      clauses: SAMPLE_COUNTS.clauses,
      templates: SAMPLE_COUNTS.templates,
      playbooks: SAMPLE_COUNTS.playbooks,
    });
    expect(report.swept.get("organization_groups")).toBe(1);
    expect(
      await testDb.$count(
        organizationGroups,
        eq(organizationGroups.id, groupId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(
        organizationGroupMembers,
        eq(organizationGroupMembers.groupId, groupId),
      ),
    ).toBe(0);
    expect(report.swept.get("chat_threads")).toBe(1);
    expect(report.swept.get("saved_searches")).toBe(1);
    // The invoice's lines go with it.
    expect(Object.fromEntries(report.billing)).toEqual({
      invoice_advance_deductions: 0,
      invoices: 1,
      expenses: 1,
      time_entries: timeEntriesBefore,
    });
    expect(
      await testDb.$count(
        invoices,
        eq(invoices.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(
        expenses,
        eq(expenses.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(
        invoiceLines,
        eq(invoiceLines.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(chatThreads, eq(chatThreads.id, extraThreadId)),
    ).toBe(0);
    expect(
      await testDb.$count(
        savedSearches,
        eq(savedSearches.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
    expect(report.swept.get("organization_letterheads")).toBe(1);
    const settings = await testDb
      .select({
        savedDesigns: organizationSettings.savedDesigns,
        revision: organizationSettings.letterheadRevision,
        empty: isNull(organizationSettings.letterheadDocx).mapWith(Boolean),
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, fixture.reviewOrgId));
    expect(settings).toHaveLength(1);
    expect(settings.at(0)).toMatchObject({ savedDesigns: [], empty: true });
    expect(settings.at(0)?.revision).not.toBe(revision);
    report.seed.unwrap("Expected the reseed to succeed");
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
    expect(
      await testDb.$count(workspaces, eq(workspaces.id, extraMatterId)),
    ).toBe(0);
    expect(await testDb.$count(contacts, eq(contacts.id, extraContactId))).toBe(
      0,
    );

    // The other organizations keep their rows and members.
    expect(
      await testDb.$count(
        workspaces,
        eq(workspaces.id, fixture.foreignWorkspaceId),
      ),
    ).toBe(1);
    expect(
      await testDb.$count(contacts, eq(contacts.id, fixture.foreignContactId)),
    ).toBe(1);
    expect(
      await testDb.$count(
        member,
        eq(member.organizationId, fixture.sharedOrgId),
      ),
    ).toBe(2);
    expect(
      await testDb.$count(
        workspaces,
        eq(workspaces.organizationId, fixture.sharedOrgId),
      ),
    ).toBe(0);
    // The review account keeps its membership; only data is reset.
    expect(
      await testDb.$count(
        member,
        and(
          eq(member.organizationId, fixture.reviewOrgId),
          eq(member.userId, fixture.reviewUserId),
        ),
      ),
    ).toBe(1);
  });

  test("reset clears an issued final invoice that deducts a paid advance", async () => {
    const [matter] = await testDb
      .select({ id: workspaces.id, clientId: workspaces.clientId })
      .from(workspaces)
      .where(eq(workspaces.organizationId, fixture.reviewOrgId))
      .limit(1);
    if (matter === undefined) {
      panic("The seeded review organization has a matter");
    }
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: fixture.reviewOrgId,
      legalName: "Review seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      country: "DE",
      defaultCurrency: "EUR",
      isDefault: false,
    });
    const shared = {
      organizationId: fixture.reviewOrgId,
      workspaceId: matter.id,
      clientId: matter.clientId,
      currency: "EUR",
      sellerProfileId,
    };
    // The advance is stored before the final invoice, so a delete that walks
    // the invoices in stored order reaches the deducted advance first.
    const advanceId = createSafeId<"invoice">();
    const advanceNumber = `ZF-${advanceId.slice(-12)}`;
    await testDb.insert(invoices).values({
      ...shared,
      id: advanceId,
      documentType: "advance",
      invoiceNumber: advanceNumber,
      invoiceDate: "2026-10-01",
      status: INVOICE_STATUS.FINALIZED,
      finalizedAt: new Date("2026-10-01T09:00:00Z"),
      netAmount: cents(1000),
      vatAmount: cents(210),
      totalAmount: cents(1210),
    });
    await testDb.insert(invoiceLines).values({
      organizationId: fixture.reviewOrgId,
      workspaceId: matter.id,
      invoiceId: advanceId,
      position: 1,
      description: "Advance for the review",
      quantity: "1",
      unitPrice: cents(1000),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(1000),
      vatAmount: cents(210),
      grossAmount: cents(1210),
      source: "manual",
    });
    await testDb.insert(invoicePayments).values({
      organizationId: fixture.reviewOrgId,
      invoiceId: advanceId,
      amount: cents(1210),
      paidOn: "2026-10-02",
      method: "bank_transfer",
      origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
      recordedBy: fixture.reviewUserId,
    });
    const finalId = createSafeId<"invoice">();
    await testDb.insert(invoices).values({
      ...shared,
      id: finalId,
      documentType: "invoice",
      invoiceDate: "2026-10-20",
      status: INVOICE_STATUS.DRAFT,
    });
    await testDb.insert(invoiceAdvanceDeductions).values({
      id: createSafeId<"invoiceAdvanceDeduction">(),
      organizationId: fixture.reviewOrgId,
      invoiceId: finalId,
      advanceInvoiceId: advanceId,
      advanceNumber,
      advanceIssueDate: "2026-10-01",
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(1000),
      vatAmount: cents(210),
      grossAmount: cents(1210),
    });
    // Issued: the reset removes deductions no writer may remove by hand.
    await testDb
      .update(invoices)
      .set({
        status: INVOICE_STATUS.FINALIZED,
        invoiceNumber: `F-${finalId.slice(-12)}`,
        finalizedAt: new Date("2026-10-20T09:00:00Z"),
      })
      .where(eq(invoices.id, finalId));

    const outcome = await resetReviewOrganization({
      config: config(fixture.reviewOrgId),
      db: ownerDb(),
      rlsDatabase: rlsDatabase(),
      runId: Bun.randomUUIDv7(),
      signal: new AbortController().signal,
      dependencies: resetDependencies,
    });
    const report = outcome.unwrap("Expected the reset to run");
    expect(report.failures).toEqual([]);
    expect(report.billing.get("invoice_advance_deductions")).toBe(1);
    expect(report.billing.get("invoices")).toBe(2);
    expect(
      await testDb.$count(
        invoiceAdvanceDeductions,
        eq(invoiceAdvanceDeductions.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(
        invoices,
        eq(invoices.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
  });
});

describe("review organization reset task", () => {
  const silentLogger = asTestRaw<SchedulerTaskContext["logger"]>({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  });
  const contextFor = (runId: string) =>
    asTestRaw<SchedulerTaskContext>({
      db: ownerDb(),
      runId,
      signal: new AbortController().signal,
      logger: silentLogger,
    });

  test("does nothing when no review organization is configured", async () => {
    const task = createResetReviewOrganizationTask({ readConfig: () => null });
    const before = await countRows(fixture.reviewOrgId);
    expect(Result.isOk(await task(contextFor(Bun.randomUUIDv7())))).toBe(true);
    expect(await countRows(fixture.reviewOrgId)).toEqual(before);
  });

  test("fails the run when the configured organization is refused", async () => {
    const task = createResetReviewOrganizationTask({
      readConfig: () => config(fixture.sharedOrgId),
      dependencies: resetDependencies,
      rlsDatabase: rlsDatabase(),
    });
    const outcome = await task(contextFor(Bun.randomUUIDv7()));
    expect(Result.isError(outcome)).toBe(true);
  });

  test("records the run's totals in the system audit", async () => {
    const runId = Bun.randomUUIDv7();
    const task = createResetReviewOrganizationTask({
      readConfig: () => config(fixture.reviewOrgId),
      dependencies: resetDependencies,
      rlsDatabase: rlsDatabase(),
    });
    (await task(contextFor(runId))).unwrap("Expected the reset run to succeed");
    const rows = await testDb
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.subject, runId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.counts).toMatchObject({
      failedDeletes: 0,
      seedFailed: 0,
      seededMatters: SAMPLE_COUNTS.matters,
      seededDocuments: SAMPLE_COUNTS.documents,
    });
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
  });

  test("is registered ungated and, without time billing, seeds everything else", async () => {
    const owners = [
      { organizationId: fixture.reviewOrgId, userId: fixture.reviewUserId },
      { organizationId: fixture.foreignOrgId, userId: fixture.otherUserId },
    ];
    const prepared = owners.map((owner) => ({
      ...owner,
      threadId: createSafeId<"chatThread">(),
      actionId: createSafeId<"outboundAction">(),
    }));
    await testDb.insert(chatThreads).values(
      prepared.map(({ threadId, organizationId, userId }) => ({
        id: threadId,
        organizationId,
        userId,
        title: "Prepared action",
      })),
    );
    await testDb.insert(outboundActions).values(
      prepared.map(({ threadId, actionId, organizationId, userId }) => ({
        id: actionId,
        organizationId,
        userId,
        chatThreadId: threadId,
        kind: "email.send" as const,
        status: "pending" as const,
        previewEncrypted: Buffer.from("preview"),
        previewIv: Buffer.alloc(12),
        previewHash: "a".repeat(64),
        expiresAt: new Date("2099-01-01T00:00:00Z"),
      })),
    );
    expect(
      await testDb.$count(
        outboundActions,
        eq(outboundActions.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(1);
    // Enrolments survive resets (they are the account's preferences).
    await testDb
      .delete(featureEnrolments)
      .where(eq(featureEnrolments.organizationId, fixture.reviewOrgId));
    const reset = createResetReviewOrganizationTask({
      readConfig: () => config(fixture.reviewOrgId),
      dependencies: {
        ...resetDependencies,
        seed: {
          documents: documentDependencies,
          timeBillingAdmitted: () => false,
        },
      },
      rlsDatabase: rlsDatabase(),
    });
    // Exercise the registered counting wrapper without a feature gate.
    const task = createSchedulerTaskRegistry(
      {
        reapOwnerlessChatTurns: async () => {},
        refreshCaseLawCoverage: () => undefined,
        syncSoftLaw: () => undefined,
        reconcilePublisherRemovals: () => undefined,
        reconcileClaimedErasures: () => undefined,
      },
      {
        resetReviewOrganization: reset,
      },
    ).get(RESET_REVIEW_ORGANIZATION_TASK);
    if (task === undefined) {
      panic("The reset task must be registered without a feature gate");
    }
    const runId = Bun.randomUUIDv7();
    const outcome = await task(contextFor(runId));
    if (outcome === undefined) {
      panic("The registered reset task must return its Result");
    }
    outcome.unwrap("Expected the reset run to succeed without time billing");
    expect(
      await testDb.$count(
        outboundActions,
        eq(outboundActions.organizationId, fixture.reviewOrgId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(
        outboundActions,
        eq(outboundActions.organizationId, fixture.foreignOrgId),
      ),
    ).toBe(1);
    expect(await countRows(fixture.reviewOrgId)).toEqual({
      ...SAMPLE_COUNTS,
      timeEntries: 0,
      rateTables: 0,
      rateEntries: 0,
    });
    expect(
      await testDb.$count(
        featureEnrolments,
        and(
          eq(featureEnrolments.organizationId, fixture.reviewOrgId),
          eq(featureEnrolments.featureId, "time-billing"),
        ),
      ),
    ).toBe(0);

    const audit = await testDb
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.subject, runId));
    expect(audit).toHaveLength(1);
    expect(audit.at(0)?.counts).toMatchObject({
      failedDeletes: 0,
      seedFailed: 0,
      seededDocuments: SAMPLE_COUNTS.documents,
      seededTimeEntries: 0,
    });

    // With time billing back, the registered task completes the sample data.
    const restored = createSchedulerTaskRegistry(
      {
        reapOwnerlessChatTurns: async () => {},
        refreshCaseLawCoverage: () => undefined,
        syncSoftLaw: () => undefined,
        reconcilePublisherRemovals: () => undefined,
        reconcileClaimedErasures: () => undefined,
      },
      {
        resetReviewOrganization: createResetReviewOrganizationTask({
          readConfig: () => config(fixture.reviewOrgId),
          dependencies: resetDependencies,
          rlsDatabase: rlsDatabase(),
        }),
      },
    ).get(RESET_REVIEW_ORGANIZATION_TASK);
    if (restored === undefined) {
      panic("The restored reset task must remain registered");
    }
    const restoredOutcome = await restored(contextFor(Bun.randomUUIDv7()));
    if (restoredOutcome === undefined) {
      panic("The restored reset task must return its Result");
    }
    restoredOutcome.unwrap("Expected the reset run to succeed");
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
  });

  test("charges every registered reset the same statements, none from its detached work", async () => {
    const task = createSchedulerTaskRegistry(
      {
        reapOwnerlessChatTurns: async () => {},
        refreshCaseLawCoverage: () => undefined,
        syncSoftLaw: () => undefined,
        reconcilePublisherRemovals: () => undefined,
        reconcileClaimedErasures: () => undefined,
      },
      {
        resetReviewOrganization: createResetReviewOrganizationTask({
          readConfig: () => config(fixture.reviewOrgId),
          dependencies: resetDependencies,
          rlsDatabase: rlsDatabase(),
        }),
      },
    ).get(RESET_REVIEW_ORGANIZATION_TASK);
    if (task === undefined) {
      panic("The reset task must be registered");
    }
    // The reseed's handlers start post-commit search flushes they do not
    // await. Those finish whenever they finish, so they must not reach the
    // task's measurement: two resets of the same organization count alike.
    const measure = async () =>
      await runWithQueryCounter(async (counter) => {
        const outcome = await task(contextFor(Bun.randomUUIDv7()));
        if (outcome === undefined) {
          panic("The registered reset task must return its Result");
        }
        outcome.unwrap("Expected the reset run to succeed");
        return counter.count + counter.transactions;
      });
    const first = await measure();
    const second = await measure();
    expect(second).toBe(first);
    expect(await countRows(fixture.reviewOrgId)).toEqual({ ...SAMPLE_COUNTS });
  });
});
