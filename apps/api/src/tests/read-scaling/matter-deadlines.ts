import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { matterDeadlines, workspaceMembers, workspaces } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import confirmMatterDeadline from "@/api/handlers/workspaces/deadlines/confirmations/create";
import createMatterDeadline from "@/api/handlers/workspaces/deadlines/create";
import dismissMatterDeadline from "@/api/handlers/workspaces/deadlines/dismissals/create";
import readMatterDeadlines from "@/api/handlers/workspaces/deadlines/list";
import previewMatterDeadline from "@/api/handlers/workspaces/deadlines/preview";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  FEATURE_REGISTRY,
  MATTER_DEADLINES_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

/** A principal whose organization holds the matter-deadlines grant. */
const grantedMatterDeadlinesSnapshot = (principal: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) =>
  createFeatureAccessSnapshot({
    ...principal,
    decisions: new Map([
      [
        MATTER_DEADLINES_FEATURE_ID,
        decideFeatureAccess({
          ...principal,
          registry: FEATURE_REGISTRY,
          featureId: MATTER_DEADLINES_FEATURE_ID,
          grants: {
            [MATTER_DEADLINES_FEATURE_ID]: [
              {
                type: "organization",
                organizationId: principal.organizationId,
              },
            ],
          },
          user: { email: "member@example.test", emailVerified: true },
          membership: true,
        }),
      ],
    ]),
  });

const instructed = (
  workspaceId: SafeId<"workspace">,
  userId: SafeId<"user">,
  index: number,
) => ({
  id: createSafeId<"matterDeadline">(),
  workspaceId,
  label: `Vyjádření ${String(index)}`,
  jurisdiction: "CZ" as const,
  triggerDate: "2026-03-02",
  periodAmount: 15,
  periodUnit: "day" as const,
  nominalEndDate: "2026-03-17",
  computedDate: "2026-03-17",
  shifts: [],
  ruleSource: "§ 57 zákona č. 99/1963 Sb.; § 40 zákona č. 500/2004 Sb.",
  holidayCoverage: "verified" as const,
  sourceType: "lawyer_instruction" as const,
  sourceInstruction: "Lhůta k vyjádření je 15 dnů.",
  proposedByUserId: userId,
});

/**
 * Seeds a matter holding `size` deadlines plus the two proposals the confirm
 * and dismiss scenarios decide, so the matter's population grows while each
 * write touches one row.
 */
export const seedMatterDeadlineScaling = async (
  database: TestDatabase,
  size: number,
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  await database.insert(user).values({
    id: userId,
    name: "Petra Malá",
    email: `${userId}@deadlines.test`,
  });
  await database.insert(organization).values({
    id: organizationId,
    name: "Malá a partneři advokátní kancelář",
    slug: organizationId,
    createdAt: new Date(),
  });
  await database.insert(member).values({
    id: mintAuthProviderIdValue(),
    userId,
    organizationId,
    role: "owner",
    createdAt: new Date(),
  });
  await database.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Spor o náhradu škody",
    reference: workspaceId,
  });
  await database
    .insert(workspaceMembers)
    .values({ id: createSafeId<"workspaceMember">(), workspaceId, userId });
  const toConfirm = instructed(workspaceId, userId, -1);
  const toDismiss = instructed(workspaceId, userId, -2);
  await database
    .insert(matterDeadlines)
    .values([
      toConfirm,
      toDismiss,
      ...Array.from({ length: size }, (_, index) =>
        instructed(workspaceId, userId, index),
      ),
    ]);
  const measured = withQueryLogger(database, queryCountLogger);
  return {
    workspaceId,
    toConfirm: toConfirm.id,
    toDismiss: toDismiss.id,
    context: {
      workspaceId,
      request: new Request("https://example.test/v1/workspaces/deadlines"),
      route: "/v1/workspaces/:workspaceId/deadlines",
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      memberRole: sessionMemberRole("owner"),
      safeDb: createSafeDb(measured, [workspaceId], organizationId, userId),
      recordAuditEvent: auditRecorderDouble(),
      featureAccessSnapshot: grantedMatterDeadlinesSnapshot({
        organizationId,
        userId,
      }),
    },
    cleanup: async () => {
      await database.delete(workspaces).where(eq(workspaces.id, workspaceId));
      await deleteOrganizationsForTest(database, [organizationId]);
      await database.delete(user).where(eq(user.id, userId));
    },
  };
};

type MatterDeadlineFixture = Awaited<
  ReturnType<typeof seedMatterDeadlineScaling>
>;

const measure = async (
  invoke: () => Promise<unknown>,
  rows: (response: unknown) => number,
) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await invoke();
    if (response instanceof HttpStatusResponse) {
      return panic("Matter deadline scaling requires success");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response)),
      rows: rows(response),
    };
  });

const one = () => 1;

const instruction = {
  label: "Odvolání",
  jurisdiction: "CZ" as const,
  triggerDate: "2026-12-09",
  period: { amount: 15, unit: "day" as const },
};

export const matterDeadlineScalingScenarios = [
  {
    name: "matter deadline list",
    definition: readMatterDeadlines,
    measure: async (fixture: MatterDeadlineFixture) =>
      await measure(
        async () =>
          await readMatterDeadlines.handler(
            asTestRaw<Parameters<typeof readMatterDeadlines.handler>[0]>({
              ...fixture.context,
              params: { workspaceId: fixture.workspaceId },
            }),
          ),
        (response) =>
          asTestRaw<{ deadlines: unknown[] }>(response).deadlines.length,
      ),
  },
  {
    name: "matter deadline preview",
    definition: previewMatterDeadline,
    measure: async (fixture: MatterDeadlineFixture) =>
      await measure(
        async () =>
          await previewMatterDeadline.handler(
            asTestRaw<Parameters<typeof previewMatterDeadline.handler>[0]>({
              ...fixture.context,
              params: { workspaceId: fixture.workspaceId },
              body: {
                jurisdiction: instruction.jurisdiction,
                triggerDate: instruction.triggerDate,
                period: instruction.period,
              },
            }),
          ),
        one,
      ),
  },
  {
    name: "matter deadline proposal",
    definition: createMatterDeadline,
    measure: async (fixture: MatterDeadlineFixture) =>
      await measure(
        async () =>
          await createMatterDeadline.handler(
            asTestRaw<Parameters<typeof createMatterDeadline.handler>[0]>({
              ...fixture.context,
              params: { workspaceId: fixture.workspaceId },
              body: {
                ...instruction,
                source: {
                  type: "lawyer_instruction",
                  instruction: "Odvolání do 15 dnů od doručení rozsudku.",
                },
              },
            }),
          ),
        one,
      ),
  },
  {
    name: "matter deadline confirmation",
    definition: confirmMatterDeadline,
    measure: async (fixture: MatterDeadlineFixture) =>
      await measure(
        async () =>
          await confirmMatterDeadline.handler(
            asTestRaw<Parameters<typeof confirmMatterDeadline.handler>[0]>({
              ...fixture.context,
              params: {
                workspaceId: fixture.workspaceId,
                deadlineId: fixture.toConfirm,
              },
            }),
          ),
        one,
      ),
  },
  {
    name: "matter deadline dismissal",
    definition: dismissMatterDeadline,
    measure: async (fixture: MatterDeadlineFixture) =>
      await measure(
        async () =>
          await dismissMatterDeadline.handler(
            asTestRaw<Parameters<typeof dismissMatterDeadline.handler>[0]>({
              ...fixture.context,
              params: {
                workspaceId: fixture.workspaceId,
                deadlineId: fixture.toDismiss,
              },
            }),
          ),
        one,
      ),
  },
];
