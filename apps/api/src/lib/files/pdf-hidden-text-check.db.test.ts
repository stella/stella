import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  pdfHiddenTextChecks,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readPdfHiddenTextCheck } from "@/api/lib/files/read-pdf-hidden-text-check";
import { recordPdfHiddenTextCheck } from "@/api/lib/files/record-pdf-hidden-text-check";
import type { ModelPdfCheck } from "@/api/lib/files/visible-pdf";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let db: TestDatabase;
const organizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const workspaceId = createSafeId<"workspace">();
const otherWorkspaceId = createSafeId<"workspace">();
const entityId = createSafeId<"entity">();
const entityVersionId = createSafeId<"entityVersion">();

const SHA256 = "a".repeat(64);
const HIDDEN_CLAUSE = "Liability cap ten million";
const FOUND = {
  status: "read",
  pageCount: 2,
  hiddenTotal: 1,
  hidden: [
    {
      pageNumber: 2,
      text: HIDDEN_CLAUSE,
      reason: "noContrast",
      box: { left: 72, top: 72, width: 120, height: 12 },
    },
  ],
  shown: { pages: ["First", "Second"], hidingPages: [2], scannedPages: [] },
} satisfies ModelPdfCheck;
const NOTHING_FOUND = {
  status: "read",
  pageCount: 2,
  hiddenTotal: 0,
  hidden: [],
  shown: null,
} satisfies ModelPdfCheck;

const record = async (check: ModelPdfCheck) => {
  await recordPdfHiddenTextCheck(
    asTestRaw<Parameters<typeof recordPdfHiddenTextCheck>[0]>(db),
    {
      check,
      entityId,
      entityVersionId,
      organizationId,
      sourceSha256Hex: SHA256,
      workspaceId,
    },
  );
};

const readAs = async (
  access: SafeId<"workspace">,
  sourceSha256Hex = SHA256,
) => {
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(db, [access], organizationId, userId),
  );
  const read = await safeDb(
    async (tx) =>
      await readPdfHiddenTextCheck(tx, {
        entityVersionId,
        organizationId,
        sourceSha256Hex,
        workspaceId,
      }),
  );
  return read.unwrap().unwrap();
};

beforeAll(async () => {
  db = await getTestDb();
  await db.insert(organization).values({
    id: organizationId,
    name: "Hidden text",
    slug: organizationId,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  await db.insert(user).values({
    id: userId,
    name: "Hidden Text User",
    email: `${userId}@example.test`,
  });
  await db.insert(workspaces).values([
    { id: workspaceId, organizationId, name: "Matter", reference: "HID-1" },
    { id: otherWorkspaceId, organizationId, name: "Other", reference: "HID-2" },
  ]);
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Contract.pdf",
    docSequence: 1,
  });
  await db
    .insert(entityVersions)
    .values({ id: entityVersionId, entityId, workspaceId, versionNumber: 1 });
});

afterAll(async () => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await db.delete(user).where(inArray(user.id, [userId]));
  await releaseTestDb();
});

test("a version keeps the result of its latest reading, and only that", async () => {
  expect(await readAs(workspaceId)).toEqual({ status: "none" });

  await record(FOUND);
  expect(await readAs(workspaceId)).toEqual({
    status: "found",
    findings: { hidden: FOUND.hidden, hiddenTotal: 1, hidingPages: [2] },
  });
  const [stored] = await db
    .select()
    .from(pdfHiddenTextChecks)
    .where(eq(pdfHiddenTextChecks.entityVersionId, entityVersionId));
  expect(stored?.hiddenPageCount).toBe(1);
  expect(stored?.findingsCiphertext?.includes(HIDDEN_CLAUSE)).toBe(false);

  await record({ status: "refused", reason: "encrypted" });
  expect(await readAs(workspaceId)).toEqual({
    status: "not_checked",
    reason: "encrypted",
  });

  await record({ status: "unfinished" });
  expect(await readAs(workspaceId)).toEqual({
    status: "not_checked",
    reason: "unfinished",
  });

  await record(NOTHING_FOUND);
  expect(await readAs(workspaceId)).toEqual({ status: "none_found" });
});

test("someone without the matter sees no result", async () => {
  await record(FOUND);
  expect(await readAs(otherWorkspaceId)).toEqual({ status: "none" });
});

test("another file of the version has no result of its own", async () => {
  await record(FOUND);
  expect(await readAs(workspaceId, "b".repeat(64))).toEqual({
    status: "none",
  });
});

test("deleting the document deletes what was found in it", async () => {
  await record(FOUND);
  await db.delete(entities).where(eq(entities.id, entityId));
  expect(
    await db
      .select({ id: pdfHiddenTextChecks.entityVersionId })
      .from(pdfHiddenTextChecks)
      .where(eq(pdfHiddenTextChecks.organizationId, organizationId)),
  ).toEqual([]);

  // A reading that ends after the deletion records nothing, without failing.
  await record(FOUND);
  expect(await readAs(workspaceId)).toEqual({ status: "none" });
});
