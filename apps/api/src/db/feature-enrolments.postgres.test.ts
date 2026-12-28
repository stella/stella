import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { FEATURE_ENROLMENT_REFUSAL_CODE } from "@stll/api-contract/feature-enrolments";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { SETTING_ORGANIZATION_ID, SETTING_USER_ID } from "@/api/db/rls";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  createMembershipScopedDb,
  createScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import enrolFeature from "@/api/handlers/organization-settings/feature-enrolments/enrol";
import getFeatureEnrolments from "@/api/handlers/organization-settings/feature-enrolments/get";
import unenrolFeature from "@/api/handlers/organization-settings/feature-enrolments/unenrol";
import type { AuditEvent } from "@/api/lib/audit-log";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { ORGANIZATION_DELETION_FOR_TEST_SQL } from "@/api/tests/helpers/organization-deletion";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";

const testState = createTestState({ file: import.meta.path, config: env });
const clock = createTestClock();

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!runPostgresTests)(
  "feature enrolment ownership (postgres)",
  () => {
    test("snapshot-less scopes admit invitation grants but exclude self-serve enrolments", async () => {
      if (!databaseUrl) {
        panic("DATABASE_URL required");
      }
      testState.setConfig("FEATURE_TIME_BILLING", true);
      testState.setConfig("FEATURE_LEGAL_LISTS", true);
      const restoreRuntimeMode = setRuntimeModeForTesting({
        mode: RUNTIME_MODE.strict,
      });
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
        [LEGAL_LISTS_FEATURE_ID]: [{ type: "organization", organizationId }],
      });
      try {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { sql: client, db } = openClient();
          try {
            await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${organizationId}, 'Enrolment organization', ${organizationId}, now())`;
            await recordNewOrganizationAccessState(db, {
              organizationId,
              now: new Date(),
            });
            await client`INSERT INTO "user" (id, name, email, email_verified) VALUES (${userId}, 'Enrolment user', ${`${userId}@example.test`}, true)`;
            await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${Bun.randomUUIDv7()}, ${organizationId}, ${userId}, 'member', now())`;
            await client`INSERT INTO feature_enrolments (user_id, organization_id, feature_id) VALUES (${userId}, ${organizationId}, 'time-billing')`;
            const snapshot = await db.transaction(
              async (tx) =>
                await resolveFeatureAccessSnapshot({
                  tx,
                  organizationId,
                  userId,
                }),
            );
            expect(snapshot.decisions.get("time-billing")?.status).toBe(
              "enabled",
            );
            await createMembershipScopedDb(markRlsDatabase(db), {
              organizationId,
              userId,
              serverValidatedWorkspaceIds: [],
            })(async (tx) => {
              const scoped = (
                await tx
                  .select({
                    featureIds: sql<
                      string[]
                    >`current_setting('app.enabled_features')::jsonb`,
                  })
                  .from(sql`(SELECT 1) AS feature_scope`)
              ).at(0);
              expect(scoped?.featureIds).toEqual([LEGAL_LISTS_FEATURE_ID]);
            });
          } finally {
            await client.unsafe(ORGANIZATION_DELETION_FOR_TEST_SQL("$1"), [
              organizationId,
            ]);
            await client`DELETE FROM "user" WHERE id = ${userId}`;
          }
        });
      } finally {
        restoreRuntimeMode();
      }
    });

    test("enrolments converge and every read and mutation isolates both the user and organization", async () => {
      if (!databaseUrl) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: client, db } = openClient();
        const scopedDatabase = markRlsDatabase(db);
        testState.setConfig("FEATURE_TIME_BILLING", true);
        const restoreRuntimeMode = setRuntimeModeForTesting({
          mode: RUNTIME_MODE.strict,
        });
        const orgA = mintAuthProviderId<"organization">();
        const orgB = mintAuthProviderId<"organization">();
        const userA = mintAuthProviderId<"user">();
        const userB = mintAuthProviderId<"user">();
        try {
          for (const orgId of [orgA, orgB]) {
            await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${orgId}, 'Enrolment organization', ${orgId}, now())`;
            await recordNewOrganizationAccessState(db, {
              organizationId: orgId,
              now: new Date(),
            });
          }
          for (const userId of [userA, userB]) {
            await client`INSERT INTO "user" (id, name, email, email_verified) VALUES (${userId}, 'Enrolment user', ${`${userId}@example.test`}, true)`;
          }
          for (const orgId of [orgA, orgB]) {
            for (const userId of [userA, userB]) {
              await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${Bun.randomUUIDv7()}, ${orgId}, ${userId}, 'member', now())`;
            }
          }
          const auditEvents: AuditEvent[] = [];
          const callerContext = {
            scopedDb: NO_DB,
            safeDb: safeDbFromScoped(
              driverScopedDb(createScopedDb(scopedDatabase, [], orgA, userA)),
            ),
            session: { activeOrganizationId: orgA },
            user: { id: userA },
            params: { featureId: "time-billing" },
            audit: auditRecorderDouble((events) => {
              auditEvents.push(...events);
            }),
          };
          for (let attempt = 0; attempt < 2; attempt++) {
            expect(
              await enrolFeature.handler(
                createTestHandlerContext<
                  Parameters<typeof enrolFeature.handler>[0]
                >(callerContext),
              ),
            ).toEqual({ featureId: "time-billing", enrolled: true });
          }
          expect(auditEvents).toHaveLength(1);
          expect(auditEvents.at(0)).toMatchObject({
            metadata: { featureId: "time-billing", enrolled: true },
          });
          expect(
            env.API_FEATURE_ACCESS_GRANTS["time-billing"]?.some(
              (grant) => grant.organizationId === orgA,
            ) ?? false,
          ).toBe(false);
          type AssertFeatureParityOptions = {
            organizationId: typeof orgA;
            userId: typeof userA;
            expectedStatus: "enabled" | "hidden";
          };
          const assertFeatureParity = async ({
            organizationId,
            userId,
            expectedStatus,
          }: AssertFeatureParityOptions) => {
            const snapshot = await db.transaction(
              async (tx) =>
                await resolveFeatureAccessSnapshot({
                  tx,
                  organizationId,
                  userId,
                }),
            );
            const callerDb = createMembershipScopedDb(scopedDatabase, {
              organizationId,
              userId,
              serverValidatedWorkspaceIds: [],
              featureAccessSnapshot: snapshot,
            });
            await callerDb(async (tx) => {
              const scoped = (
                await tx
                  .select({
                    featureIds: sql<
                      string[]
                    >`coalesce(nullif(current_setting('app.enabled_features', true), ''), '[]')::jsonb`,
                  })
                  .from(sql`(SELECT 1) AS feature_scope`)
              ).at(0);
              expect(scoped).toBeDefined();
              expect(scoped?.featureIds).toEqual(
                [...snapshot.decisions]
                  .filter(([, decision]) => decision.status === "enabled")
                  .map(([featureId]) => featureId),
              );
              expect(snapshot.decisions.get("time-billing")?.status).toBe(
                expectedStatus,
              );
            });
          };
          for (const userId of [userA, userB]) {
            for (const orgId of [orgA, orgB]) {
              const owns = userId === userA && orgId === orgA;
              await assertFeatureParity({
                organizationId: orgId,
                userId,
                expectedStatus: owns ? "enabled" : "hidden",
              });
              expect(
                await getFeatureEnrolments.handler(
                  createTestHandlerContext<
                    Parameters<typeof getFeatureEnrolments.handler>[0]
                  >({
                    audit: NO_AUDIT,
                    scopedDb: NO_DB,
                    safeDb: safeDbFromScoped(
                      driverScopedDb(
                        createScopedDb(scopedDatabase, [], orgId, userId),
                      ),
                    ),
                    session: { activeOrganizationId: orgId },
                    user: { id: userId },
                  }),
                ),
              ).toEqual({
                features: [
                  { featureId: "time-billing", enrolled: owns, requires: [] },
                  {
                    featureId: "activity-timeline",
                    enrolled: false,
                    requires: ["time-billing"],
                  },
                  { featureId: "local-agents", enrolled: false, requires: [] },
                ],
              });
              await client.begin(async (tx) => {
                await tx`SELECT set_config('role', 'stella', true), set_config(${SETTING_ORGANIZATION_ID}, ${orgId}, true), set_config(${SETTING_USER_ID}, ${userId}, true)`;
                const visible =
                  await tx`SELECT feature_id FROM feature_enrolments`;
                expect(visible).toEqual(
                  owns ? [{ feature_id: "time-billing" }] : [],
                );
                if (owns) {
                  return;
                }
                const updated =
                  await tx`UPDATE feature_enrolments SET created_at = now() WHERE user_id = ${userA} AND organization_id = ${orgA} RETURNING feature_id`;
                expect(updated).toHaveLength(0);
                const deleted =
                  await tx`DELETE FROM feature_enrolments WHERE user_id = ${userA} AND organization_id = ${orgA} RETURNING feature_id`;
                expect(deleted).toHaveLength(0);
              });
              if (owns) {
                continue;
              }
              expect(
                await rejectionOf(
                  client.begin(async (tx) => {
                    await tx`SELECT set_config('role', 'stella', true), set_config(${SETTING_ORGANIZATION_ID}, ${orgId}, true), set_config(${SETTING_USER_ID}, ${userId}, true)`;
                    await tx`INSERT INTO feature_enrolments (user_id, organization_id, feature_id) VALUES (${userA}, ${orgA}, 'time-billing')`;
                  }),
                ),
              ).toMatchObject({
                message:
                  'new row violates row-level security policy for table "feature_enrolments"',
              });
            }
          }
          await client`UPDATE "user" SET email_verified = false WHERE id = ${userA}`;
          await assertFeatureParity({
            organizationId: orgA,
            userId: userA,
            expectedStatus: "hidden",
          });
          await client`UPDATE "user" SET email_verified = true, deleted_at = now() WHERE id = ${userA}`;
          await assertFeatureParity({
            organizationId: orgA,
            userId: userA,
            expectedStatus: "hidden",
          });
          await client`UPDATE "user" SET deleted_at = NULL WHERE id = ${userA}`;
          await client`DELETE FROM member WHERE organization_id = ${orgA} AND user_id = ${userA}`;
          await assertFeatureParity({
            organizationId: orgA,
            userId: userA,
            expectedStatus: "hidden",
          });
          await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${Bun.randomUUIDv7()}, ${orgA}, ${userA}, 'member', now())`;
          testState.setConfig("FEATURE_TIME_BILLING", false);
          await assertFeatureParity({
            organizationId: orgA,
            userId: userA,
            expectedStatus: "hidden",
          });
          testState.setConfig("FEATURE_TIME_BILLING", true);
          await assertFeatureParity({
            organizationId: orgA,
            userId: userA,
            expectedStatus: "enabled",
          });
          for (const changed of ["user", "organization"] as const) {
            expect(
              await rejectionOf(
                client.begin(async (tx) => {
                  await tx`SELECT set_config('role', 'stella', true), set_config(${SETTING_ORGANIZATION_ID}, ${orgA}, true), set_config(${SETTING_USER_ID}, ${userA}, true)`;
                  await tx`UPDATE feature_enrolments SET user_id = ${changed === "user" ? userB : userA}, organization_id = ${changed === "organization" ? orgB : orgA}`;
                }),
              ),
            ).toMatchObject({
              message:
                'new row violates row-level security policy for table "feature_enrolments"',
            });
          }
          for (let attempt = 0; attempt < 2; attempt++) {
            expect(
              await unenrolFeature.handler(
                createTestHandlerContext<
                  Parameters<typeof unenrolFeature.handler>[0]
                >(callerContext),
              ),
            ).toEqual({ featureId: "time-billing", enrolled: false });
          }
          expect(auditEvents).toHaveLength(2);
          expect(auditEvents.at(1)).toMatchObject({
            metadata: { featureId: "time-billing", enrolled: false },
          });
          expect(
            await getFeatureEnrolments.handler(
              createTestHandlerContext<
                Parameters<typeof getFeatureEnrolments.handler>[0]
              >(callerContext),
            ),
          ).toEqual({
            features: [
              { featureId: "time-billing", enrolled: false, requires: [] },
              {
                featureId: "activity-timeline",
                enrolled: false,
                requires: ["time-billing"],
              },
              { featureId: "local-agents", enrolled: false, requires: [] },
            ],
          });
          testState.setConfig("FEATURE_TIME_BILLING", false);
          expect(
            await getFeatureEnrolments.handler(
              createTestHandlerContext<
                Parameters<typeof getFeatureEnrolments.handler>[0]
              >(callerContext),
            ),
          ).toEqual({
            features: [
              { featureId: "local-agents", enrolled: false, requires: [] },
            ],
          });
          expect(
            await enrolFeature.handler(
              createTestHandlerContext<
                Parameters<typeof enrolFeature.handler>[0]
              >(callerContext),
            ),
          ).toMatchObject({ code: 404 });
          expect(
            await unenrolFeature.handler(
              createTestHandlerContext<
                Parameters<typeof unenrolFeature.handler>[0]
              >(callerContext),
            ),
          ).toMatchObject({ code: 404 });
          expect(auditEvents).toHaveLength(2);
        } finally {
          restoreRuntimeMode();
          for (const orgId of [orgA, orgB]) {
            await client.unsafe(ORGANIZATION_DELETION_FOR_TEST_SQL("$1"), [
              orgId,
            ]);
          }
          for (const userId of [userA, userB]) {
            await client`DELETE FROM "user" WHERE id = ${userId}`;
          }
        }
      });
    });

    test("turning agents on the member's computer off ends the run there", async () => {
      if (!databaseUrl) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: client, db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        const desktopId = Bun.randomUUIDv7();
        const runId = Bun.randomUUIDv7();
        try {
          await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${organizationId}, 'Enrolment organization', ${organizationId}, now())`;
          await recordNewOrganizationAccessState(db, {
            organizationId,
            now: new Date(clock.now()),
          });
          await client`INSERT INTO "user" (id, name, email, email_verified) VALUES (${userId}, 'Enrolment user', ${`${userId}@example.test`}, true)`;
          await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${Bun.randomUUIDv7()}, ${organizationId}, ${userId}, 'member', now())`;
          await client`INSERT INTO feature_enrolments (user_id, organization_id, feature_id) VALUES (${userId}, ${organizationId}, 'local-agents')`;
          await client`INSERT INTO desktop_runners (user_id, organization_id, desktop_id, device_jkt, key_id, session_id, instance_id, connection, protocol, app_version, sidecar_version, harnesses, connected_at, last_seen_at) VALUES (${userId}, ${organizationId}, ${desktopId}, 'device', 'key', ${Bun.randomUUIDv7()}, 'api-elsewhere', 'connected', 1, '1.4.0', '1.4.0', '[]'::jsonb, now(), now())`;
          await client`INSERT INTO desktop_runner_runs (run_id, user_id, organization_id, desktop_id, device_jkt, harness, harness_version, workspace_ids, state, delivered_at, accepted_at, lease_expires_at) VALUES (${runId}, ${userId}, ${organizationId}, ${desktopId}, 'device', 'codex', '1.0.0', '{}', 'running', now(), now(), now() + interval '1 minute')`;
          const readRun = async () =>
            (
              await client<
                {
                  state: string;
                  lost_reason: string | null;
                  connection: string;
                }[]
              >`SELECT r.state, r.lost_reason, c.connection FROM desktop_runner_runs r JOIN desktop_runners c USING (user_id, organization_id, desktop_id, device_jkt) WHERE r.run_id = ${runId}`
            ).at(0);

          await unenrolFeature.handler(
            createTestHandlerContext<
              Parameters<typeof unenrolFeature.handler>[0]
            >({
              scopedDb: NO_DB,
              safeDb: safeDbFromScoped(
                driverScopedDb(
                  createScopedDb(
                    markRlsDatabase(db),
                    [],
                    organizationId,
                    userId,
                  ),
                ),
              ),
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              params: { featureId: "local-agents" },
              audit: auditRecorderDouble(),
            }),
          );
          // The run ends after the switch committed, beside its answer.
          expect(
            await waitForExternalState({
              description: "the run ended",
              read: async () => {
                const run = await readRun();
                return run?.state === "running" ? null : run;
              },
            }),
          ).toEqual({
            state: "lost",
            lost_reason: "turned_off_by_member",
            connection: "disconnected",
          });
        } finally {
          await client.unsafe(ORGANIZATION_DELETION_FOR_TEST_SQL("$1"), [
            organizationId,
          ]);
          await client`DELETE FROM "user" WHERE id = ${userId}`;
        }
      });
    });

    test("the activity timeline turns on only after time billing and stops with it", async () => {
      if (!databaseUrl) {
        panic("DATABASE_URL required");
      }
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { sql: client, db } = openClient();
        const scopedDatabase = markRlsDatabase(db);
        testState.setConfig("FEATURE_TIME_BILLING", true);
        const restoreRuntimeMode = setRuntimeModeForTesting({
          mode: RUNTIME_MODE.strict,
        });
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        try {
          await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${organizationId}, 'Enrolment organization', ${organizationId}, now())`;
          await recordNewOrganizationAccessState(db, {
            organizationId,
            now: new Date(clock.now()),
          });
          await client`INSERT INTO "user" (id, name, email, email_verified) VALUES (${userId}, 'Enrolment user', ${`${userId}@example.test`}, true)`;
          await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${Bun.randomUUIDv7()}, ${organizationId}, ${userId}, 'member', now())`;
          const auditEvents: AuditEvent[] = [];
          const contextFor = (featureId: SelfServeFeatureId) => ({
            scopedDb: NO_DB,
            safeDb: safeDbFromScoped(
              driverScopedDb(
                createScopedDb(scopedDatabase, [], organizationId, userId),
              ),
            ),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            params: { featureId },
            audit: auditRecorderDouble((events) => {
              auditEvents.push(...events);
            }),
          });
          const enrol = async (featureId: SelfServeFeatureId) =>
            await enrolFeature.handler(
              createTestHandlerContext<
                Parameters<typeof enrolFeature.handler>[0]
              >(contextFor(featureId)),
            );
          const unenrol = async (featureId: SelfServeFeatureId) =>
            await unenrolFeature.handler(
              createTestHandlerContext<
                Parameters<typeof unenrolFeature.handler>[0]
              >(contextFor(featureId)),
            );
          const activityStatus = async () =>
            (
              await db.transaction(
                async (tx) =>
                  await resolveFeatureAccessSnapshot({
                    tx,
                    organizationId,
                    userId,
                  }),
              )
            ).decisions.get("activity-timeline")?.status;
          const enrolled = async () =>
            (
              await client<
                { feature_id: string }[]
              >`SELECT feature_id FROM feature_enrolments WHERE user_id = ${userId} AND organization_id = ${organizationId} ORDER BY feature_id`
            ).map((row) => row.feature_id);

          expect(await enrol("activity-timeline")).toMatchObject({
            code: 409,
            response: {
              code: FEATURE_ENROLMENT_REFUSAL_CODE.prerequisiteNotEnrolled,
              message: "activity-timeline requires time-billing",
            },
          });
          expect(await enrolled()).toEqual([]);
          expect(auditEvents).toHaveLength(0);
          expect(await activityStatus()).toBe("hidden");

          expect(await enrol("time-billing")).toEqual({
            featureId: "time-billing",
            enrolled: true,
          });
          expect(await activityStatus()).toBe("hidden");
          expect(await enrol("activity-timeline")).toEqual({
            featureId: "activity-timeline",
            enrolled: true,
          });
          expect(await enrolled()).toEqual([
            "activity-timeline",
            "time-billing",
          ]);
          expect(await activityStatus()).toBe("enabled");

          expect(await unenrol("time-billing")).toEqual({
            featureId: "time-billing",
            enrolled: false,
          });
          expect(await enrolled()).toEqual([]);
          expect(await activityStatus()).toBe("hidden");
          const changes = auditEvents.map(({ metadata }) => metadata);
          expect(changes.slice(0, 2)).toEqual([
            {
              field: "featureEnrolment",
              featureId: "time-billing",
              enrolled: true,
            },
            {
              field: "featureEnrolment",
              featureId: "activity-timeline",
              enrolled: true,
            },
          ]);
          expect(changes.slice(2)).toHaveLength(2);
          expect(changes.slice(2)).toEqual(
            expect.arrayContaining([
              {
                field: "featureEnrolment",
                featureId: "time-billing",
                enrolled: false,
              },
              {
                field: "featureEnrolment",
                featureId: "activity-timeline",
                enrolled: false,
              },
            ]),
          );
        } finally {
          restoreRuntimeMode();
          await client.unsafe(ORGANIZATION_DELETION_FOR_TEST_SQL("$1"), [
            organizationId,
          ]);
          await client`DELETE FROM "user" WHERE id = ${userId}`;
        }
      });
    });
  },
);
