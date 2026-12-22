import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import { Temporal } from "@stll/time";

import { usageEvents } from "@/api/db/schema";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { readAccountActivity } from "@/api/lib/db/account-activity-review";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the shared PGlite schema is initialized on first use
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

test("account activity groups grants and metered work within one organization and half-open window", async () => {
  const { testDb, ids } = fixture;
  const start = new Date(Temporal.Now.instant().epochMilliseconds - 60_000);
  const end = new Date(start.getTime() + 300_000);
  const userId = ids.userA1;
  const organizationId = ids.orgA;
  const grant = {
    action: AUDIT_ACTION.DOWNLOAD,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    resourceId: createSafeId<"entity">(),
  } as const;
  const zip = { ...grant, metadata: { archiveType: "zip" } };
  const usage = {
    userId,
    organizationId,
    createdAt: start,
    periodStart: start,
    periodEnd: end,
    actionType: "transcription",
    modelRole: "transcription",
    serviceTier: "standard",
    unitsConsumed: 999,
  } as const;
  const record = createAuditRecorder({
    userId,
    organizationId,
    workspaceId: ids.wsA1,
    server: null,
    request: new Request("https://example.test/"),
  });
  const otherOrg = createAuditRecorder({
    userId,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    server: null,
    request: new Request("https://example.test/"),
  });
  await fixture.scopedQuery(
    [ids.wsB1],
    ids.orgB,
    async (tx) => {
      await otherOrg(tx, zip);
    },
    userId,
  );
  await fixture.scopedQuery(
    [ids.wsA1],
    organizationId,
    async (tx) => {
      await record(tx, [
        ...Array.from({ length: 10 }, () => grant),
        ...Array.from(
          { length: 20 },
          () =>
            ({
              ...grant,
              action: AUDIT_ACTION.ACCESS,
              resourceId: createSafeId<"entity">(),
            }) as const,
        ),
      ]);
    },
    userId,
  );
  await testDb
    .insert(usageEvents)
    .values([
      usage,
      { ...usage, organizationId: ids.orgB },
      { ...usage, createdAt: end },
      { ...usage, createdAt: new Date(start.getTime() - 1) },
    ]);
  expect(
    (await readAccountActivity(testDb, organizationId, end)).reviews,
  ).toEqual([]);
  await fixture.scopedQuery(
    [ids.wsA1],
    organizationId,
    async (tx) => {
      await record(tx, [
        zip,
        ...Array.from({ length: 9 }, () => ({
          ...grant,
          resourceId: createSafeId<"entity">(),
        })),
        ...Array.from(
          { length: 20 },
          () =>
            ({
              ...grant,
              action: AUDIT_ACTION.ACCESS,
              metadata: { disposition: "inline" },
              resourceId: createSafeId<"entity">(),
            }) as const,
        ),
      ]);
    },
    userId,
  );
  await testDb.insert(usageEvents).values([
    { ...usage, unitsConsumed: 1 },
    ...Array.from({ length: 50 }, () => ({
      ...usage,
      userId: ids.userAdmin,
      unitsConsumed: 1,
    })),
  ]);
  const result = await readAccountActivity(testDb, organizationId, end);
  expect(result.grantsTruncated).toBe(false);
  expect(result.usageTruncated).toBe(false);
  expect(result.reviews).toHaveLength(2);
  expect(result.reviews).toContainEqual({
    userId,
    counts: {
      inlineEntities: 20,
      downloadedEntities: 10,
      zipGrants: 1,
      usageEvents: 2,
      usageUnits: 1000,
    },
    reasons: [
      "inlineEntities",
      "downloadedEntities",
      "zipGrants",
      "usageUnits",
    ],
  });
  expect(
    result.reviews.find((review) => review.userId === ids.userAdmin)?.reasons,
  ).toEqual(["usageEvents"]);
  expect(JSON.stringify(result)).not.toContain(grant.resourceId);
});
