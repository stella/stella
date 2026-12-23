import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { anonymizationBlacklistEntries, vatRates } from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import updateAnonymizationBlacklist from "@/api/handlers/organization-settings/anonymization-blacklist/update";
import applyVatRatePreset from "@/api/handlers/vat-rates/presets/create";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createOrganizationScopedTestDb } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScalingTempTables } from "@/api/tests/read-scaling/entity-fixture";

// The audit recorder is stubbed: the measured statements are the write's own,
// which are the ones that could grow with the data its scope already holds.
const noopAuditRecorder: AuditRecorder = async () => {
  await Promise.resolve();
};

const TIME_BILLING_FEATURE =
  "time-billing" satisfies keyof typeof FEATURE_REGISTRY;

/** The actor is enrolled in time and billing, which owns the VAT rate routes. */
const timeBillingAccess = (organizationId: string, userId: string) =>
  createFeatureAccessSnapshot({
    organizationId,
    userId,
    decisions: new Map([
      [
        TIME_BILLING_FEATURE,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: TIME_BILLING_FEATURE,
          grants: {},
          organizationId,
          userId,
          user: { email: `${userId}@example.test`, emailVerified: true },
          membership: true,
          enrolments: [
            { featureId: TIME_BILLING_FEATURE, organizationId, userId },
          ],
        }),
      ],
    ]),
  });

type WriteActor = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

type WriteScopeRows = {
  insert: (actor: WriteActor) => Promise<void>;
  remove: (actor: WriteActor) => Promise<void>;
};

/** An organization, its owner and the rows the measured write's scope holds. */
const seedWriteScaling = async (db: GatedTestDb, rows: WriteScopeRows) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Write fixture",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(user).values({
    id: userId,
    name: "Write actor",
    email: `${userId}@example.test`,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  await rows.insert({ organizationId, userId });
  const safeDb: SafeDb = async (work) =>
    await Result.tryPromise(async () => await db.transaction(work));
  return {
    organizationId,
    userId,
    safeDb,
    scopedDb: createOrganizationScopedTestDb(markRlsDatabase(db), {
      organizationId,
      userId,
    }),
    cleanup: async () => {
      await rows.remove({ organizationId, userId });
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

type WriteFixture = Awaited<ReturnType<typeof seedWriteScaling>>;

/**
 * An organization whose VAT rate table already holds `size` periods under
 * codes no preset uses, so applying a preset reads past all of them.
 */
const seedVatRateWriteScaling = async (db: GatedTestDb, size: number) =>
  await seedWriteScaling(db, {
    insert: async ({ organizationId }) => {
      await db.insert(vatRates).values(
        Array.from({ length: size }, (_, index) => ({
          organizationId,
          code: `existing-${String(index)}`,
          name: `Existing rate ${String(index)}`,
          rateBps: 1000,
          validFrom: "2020-01-01",
        })),
      );
    },
    remove: async ({ organizationId }) => {
      await db
        .delete(vatRates)
        .where(eq(vatRates.organizationId, organizationId));
    },
  });

/** An organization whose always-mask list already holds `size` terms. */
const seedAlwaysMaskWriteScaling = async (db: GatedTestDb, size: number) =>
  await seedWriteScaling(db, {
    insert: async ({ organizationId, userId }) => {
      await db.insert(anonymizationBlacklistEntries).values(
        Array.from({ length: size }, (_, index) => ({
          id: createSafeId<"anonymizationBlacklistEntry">(),
          organizationId,
          canonical: `Existing term ${String(index)}`,
          label: "person",
          variants: [],
          enabled: true,
          createdBy: userId,
          updatedBy: userId,
        })),
      );
    },
    remove: async ({ organizationId }) => {
      await db
        .delete(anonymizationBlacklistEntries)
        .where(
          eq(anonymizationBlacklistEntries.organizationId, organizationId),
        );
    },
  });

/** The same endpoint definitions are mounted by the API and exercised by the harness. */
export const writeScalingScenarios = [
  {
    name: "VAT rate preset",
    definition: applyVatRatePreset,
    prepare: async (db: GatedTestDb) =>
      await createScalingTempTables(db, [vatRates]),
    seed: seedVatRateWriteScaling,
    measure: async (fixture: WriteFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await applyVatRatePreset.handler(
          asTestRaw<Parameters<typeof applyVatRatePreset.handler>[0]>({
            body: { country: "CZ" },
            user: { id: fixture.userId },
            session: { activeOrganizationId: fixture.organizationId },
            memberRole: sessionMemberRole("owner"),
            featureAccessSnapshot: timeBillingAccess(
              fixture.organizationId,
              fixture.userId,
            ),
            safeDb: fixture.safeDb,
            scopedDb: fixture.scopedDb,
            recordAuditEvent: noopAuditRecorder,
            request: new Request(
              "https://example.test/v1/vat-rates/apply-preset",
              { method: "POST" },
            ),
            route: "/v1/vat-rates/apply-preset" satisfies ApiRoutePath,
          }),
        );
        if (response instanceof HttpStatusResponse) {
          panic(
            "VAT rate preset scaling requires a successful handler response",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
        };
      }),
  },
  {
    name: "Always-mask list change",
    definition: updateAnonymizationBlacklist,
    seed: seedAlwaysMaskWriteScaling,
    measure: async (fixture: WriteFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await updateAnonymizationBlacklist.handler(
          asTestRaw<Parameters<typeof updateAnonymizationBlacklist.handler>[0]>(
            {
              body: {
                add: [{ canonical: "Added term", label: "person" }],
                remove: ["Existing term 0"],
              },
              user: { id: fixture.userId },
              session: { activeOrganizationId: fixture.organizationId },
              memberRole: sessionMemberRole("owner"),
              safeDb: fixture.safeDb,
              scopedDb: fixture.scopedDb,
              recordAuditEvent: noopAuditRecorder,
              request: new Request(
                "https://example.test/v1/organization-settings/anonymization-blacklist",
                { method: "PATCH" },
              ),
              route:
                "/v1/organization-settings/anonymization-blacklist" satisfies ApiRoutePath,
            },
          ),
        );
        if (
          response instanceof HttpStatusResponse ||
          response.added !== 1 ||
          response.removed !== 1
        ) {
          panic("Always-mask scaling requires one term added and one removed");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
        };
      }),
  },
];
