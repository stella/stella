import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { organizationSettings } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveOrganizationMemoryExtractionConsent } from "@/api/lib/memory/memory-access";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const enabledAt = new Date("2026-06-01T12:00:00.000Z");
const NO_CONSENT = { enabled: false, enabledAt: null } as const;

let testDb: TestDatabase;
let ids: TestIds;
let original: (typeof organizationSettings.$inferSelect)[];

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  original = await testDb
    .select()
    .from(organizationSettings)
    .where(inArray(organizationSettings.organizationId, [ids.orgA, ids.orgB]));
});

afterAll(async () => {
  await testDb
    .delete(organizationSettings)
    .where(inArray(organizationSettings.organizationId, [ids.orgA, ids.orgB]));
  if (original.length > 0) {
    await testDb.insert(organizationSettings).values(original);
  }
  await releaseRlsFixture();
});

const store = async (
  organizationId: SafeId<"organization">,
  consent: { enabled: boolean; enabledAt: Date | null },
) => {
  const set = {
    memoryExtractionEnabled: consent.enabled,
    memoryExtractionEnabledAt: consent.enabledAt,
  };
  await testDb
    .insert(organizationSettings)
    .values({ organizationId, ...set })
    .onConflictDoUpdate({ target: organizationSettings.organizationId, set });
};

const consentOf = async (organizationId: SafeId<"organization">) =>
  await testDb.transaction(
    async (tx) =>
      await resolveOrganizationMemoryExtractionConsent({
        tx: testTransaction(tx),
        organizationId,
      }),
  );

test("an organization's memory consent needs its own switch and its date", async () => {
  // The other organization consents throughout; it never answers for this one.
  await store(ids.orgB, { enabled: true, enabledAt });

  await testDb
    .delete(organizationSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA));
  expect(await consentOf(ids.orgA)).toEqual(NO_CONSENT);

  await store(ids.orgA, { enabled: false, enabledAt });
  expect(await consentOf(ids.orgA)).toEqual(NO_CONSENT);

  await store(ids.orgA, { enabled: true, enabledAt: null });
  expect(await consentOf(ids.orgA)).toEqual(NO_CONSENT);

  await store(ids.orgA, { enabled: true, enabledAt });
  expect(await consentOf(ids.orgA)).toEqual({ enabled: true, enabledAt });
});
