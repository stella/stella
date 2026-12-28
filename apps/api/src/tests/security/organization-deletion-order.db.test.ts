import { afterAll, beforeAll, expect, test } from "bun:test";

import { organization, user } from "@/api/db/auth-schema";
import { completeOrganizationDeletion } from "@/api/lib/organization-storage-teardown";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { seedReadyOrganizationAuditExport } from "@/api/tests/helpers/organization-audit-export";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let db: TestDatabase;

// timeout: migrate the PGlite database.
beforeAll(async () => {
  db = await getTestDb();
}, 120_000);
afterAll(releaseTestDb);

// PGlite has one connection, so no second writer can race the deletion here.
// The order of the statements is what fences one out.
test("an organization deletion locks its audit archive, then the organization, before it writes", async () => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Linden Chambers",
    slug: organizationId,
    createdAt: new Date("2026-10-01T09:00:00.000Z"),
  });
  await db.insert(user).values({
    id: userId,
    name: "Marta Lind",
    email: `${userId}@stella.dev`,
    emailVerified: true,
  });
  await seedReadyOrganizationAuditExport({ db, userId, organizationId });

  const statements: string[] = [];
  const watched = withQueryLogger(db, {
    logQuery: (query) => {
      statements.push(query);
    },
  });
  const deletion = await watched.transaction(
    async (tx) =>
      await completeOrganizationDeletion({
        deletedBy: userId,
        organizationId,
        tx: testTransaction(tx),
      }),
  );
  expect(deletion.type).toBe("deleted");

  const firstOf = (pattern: RegExp) =>
    statements.findIndex((statement) => pattern.test(statement));
  const steps = {
    archiveLock: firstOf(/from "account_exports".*for no key update/isu),
    organizationLock: firstOf(/from "organization".*for update/isu),
    firstWrite: firstOf(/^\s*(?:insert into|update|delete from)\s/iu),
    organizationDelete: firstOf(/^delete from "organization"/iu),
  };
  // Every step ran as its own statement, so the order below compares real positions.
  expect(Object.values(steps)).not.toContain(-1);
  expect(new Set(Object.values(steps)).size).toBe(4);
  expect(
    Object.entries(steps)
      .toSorted(([, left], [, right]) => left - right)
      .map(([step]) => step),
  ).toEqual([
    "archiveLock",
    "organizationLock",
    "firstWrite",
    "organizationDelete",
  ]);
});
