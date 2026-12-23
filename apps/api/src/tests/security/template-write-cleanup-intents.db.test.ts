import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { bufferObjectCleanupIntents, templates } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import {
  reserveObjectCleanupIntentsForKey,
  settleObjectCleanupIntentsAfterWriter,
} from "@/api/lib/buffer-intent-reconciliation";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const uuid = () => Bun.randomUUIDv7();
const organizationId = mintAuthProviderId<"organization">();
const otherOrganizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const otherUserId = mintAuthProviderId<"user">();
const templateId = createSafeId<"template">();
const otherTemplateId = createSafeId<"template">();

let testDb: TestDatabase;
let scopedSafeDb: SafeDb;
let otherWriterSafeDb: SafeDb;
let schemaPolicyExpression: string;
let migratedPolicyExpression: string;

const MIGRATIONS_DIR = nodePath.resolve(import.meta.dir, "../../../drizzle");
const ALTER_INSERT_POLICY = 'ALTER POLICY "buffer_object_cleanup_insert"';

/** The policy as the newest migration that alters it leaves it. */
const newestInsertPolicyStatement = (): string => {
  const migrations = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .toSorted()
    .toReversed();
  for (const migration of migrations) {
    const statement = readFileSync(
      nodePath.join(MIGRATIONS_DIR, migration, "migration.sql"),
      "utf-8",
    )
      .split("--> statement-breakpoint")
      .map((source) => source.trim())
      .findLast((source) => source.includes(ALTER_INSERT_POLICY));
    if (statement !== undefined) {
      return statement;
    }
  }
  return panic(`No migration contains ${ALTER_INSERT_POLICY}`);
};

const insertPolicy = getTableConfig(bufferObjectCleanupIntents).policies.find(
  ({ name }) => name === "buffer_object_cleanup_insert",
);
if (insertPolicy?.withCheck === undefined) {
  panic("Schema insert policy is missing its WITH CHECK expression");
}
const schemaInsertPolicySql = new PgDialect().sqlToQuery(
  insertPolicy.withCheck,
).sql;

const readInsertPolicyExpression = async (): Promise<string> => {
  const rows = await testDb.execute<{ expression: string }>(sql`
    SELECT pg_catalog.pg_get_expr(polwithcheck, polrelid) AS expression
    FROM pg_catalog.pg_policy
    WHERE polname = 'buffer_object_cleanup_insert'
      AND polrelid = 'public.buffer_object_cleanup_intents'::regclass
  `);
  const expression = rows.rows.at(0)?.expression;
  if (expression === undefined) {
    panic("Template cleanup insert policy is missing");
  }
  return expression;
};

const reserve = async (objectKey: string) =>
  await reserveObjectCleanupIntentsForKey({
    objectKey,
    organizationId,
    safeDb: scopedSafeDb,
    workspaceIds: [],
  });

beforeAll(async () => {
  testDb = await getTestDb();
  await testDb.insert(user).values([
    {
      id: userId,
      name: "Template writer",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: otherUserId,
      name: "Other template writer",
      email: `${otherUserId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]);
  await testDb.insert(organization).values([
    {
      id: organizationId,
      name: "Template intent organization",
      slug: `template-intent-${organizationId}`,
      createdAt: new Date(),
    },
    {
      id: otherOrganizationId,
      name: "Other template intent organization",
      slug: `other-template-intent-${otherOrganizationId}`,
      createdAt: new Date(),
    },
  ]);
  await Promise.all(
    [organizationId, otherOrganizationId].map(
      async (id) =>
        await recordNewOrganizationAccessState(testDb, {
          organizationId: id,
          now: new Date(),
        }),
    ),
  );
  await testDb.insert(member).values([
    {
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "owner",
      createdAt: new Date(),
    },
    {
      id: mintAuthProviderIdValue(),
      organizationId: otherOrganizationId,
      userId,
      role: "owner",
      createdAt: new Date(),
    },
    {
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: otherUserId,
      role: "owner",
      createdAt: new Date(),
    },
  ]);
  await testDb.insert(templates).values([
    {
      id: templateId,
      organizationId,
      name: "Template",
      fileName: "template.docx",
      s3Key: buildTemplateS3Key(organizationId, templateId),
      sizeBytes: 1,
      createdBy: userId,
    },
    {
      id: otherTemplateId,
      organizationId: otherOrganizationId,
      name: "Other template",
      fileName: "other.docx",
      s3Key: buildTemplateS3Key(otherOrganizationId, otherTemplateId),
      sizeBytes: 1,
      createdBy: userId,
    },
  ]);
  scopedSafeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [], organizationId, userId),
  );
  otherWriterSafeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, [], organizationId, otherUserId),
  );

  await testDb.execute(
    sql.raw(
      `ALTER POLICY "buffer_object_cleanup_insert" ON "buffer_object_cleanup_intents" WITH CHECK (${schemaInsertPolicySql})`,
    ),
  );
  schemaPolicyExpression = await readInsertPolicyExpression();
  await testDb.execute(sql.raw(newestInsertPolicyStatement()));
  migratedPolicyExpression = await readInsertPolicyExpression();
}, 120_000);

afterAll(async () => {
  await testDb
    .delete(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.organizationId, organizationId));
  await testDb.delete(templates).where(eq(templates.id, templateId));
  await testDb.delete(templates).where(eq(templates.id, otherTemplateId));
  await deleteOrganizationsForTest(testDb, [organizationId]);
  await deleteOrganizationsForTest(testDb, [otherOrganizationId]);
  await testDb.delete(user).where(eq(user.id, userId));
  await testDb.delete(user).where(eq(user.id, otherUserId));
  await releaseTestDb();
});

describe("template write cleanup intent RLS", () => {
  test("the migration preserves the schema-generated insert policy", () => {
    expect(migratedPolicyExpression).toBe(schemaPolicyExpression);
  });

  test("admits a new template object before the template exists", async () => {
    const objectKey = `${organizationId}/templates/${createSafeId<"template">()}.docx`;
    const result = await reserve(objectKey);
    expect(Result.isOk(result)).toBeTrue();
  });

  test("admits only a unique attempt key under an existing tenant template", async () => {
    const result = await reserve(
      `${organizationId}/templates/${templateId}/write-${uuid()}.docx`,
    );

    expect(Result.isOk(result)).toBeTrue();
  });

  test.each([
    [
      "current published template object",
      () => `${organizationId}/templates/${templateId}.docx`,
    ],
    [
      "another organization creation key",
      () =>
        `${otherOrganizationId}/templates/${createSafeId<"template">()}.docx`,
    ],
    [
      "malformed creation identity",
      () => `${organizationId}/templates/not-a-uuid.docx`,
    ],
    [
      "unseparated creation identity",
      () => `${organizationId}/templates/${"a".repeat(36)}.docx`,
    ],
    [
      "arbitrary creation prefix",
      () => `${organizationId}/style-sets/${createSafeId<"template">()}.docx`,
    ],
    [
      "nested creation key",
      () =>
        `${organizationId}/templates/${createSafeId<"template">()}.docx/extra`,
    ],
    [
      "trailing-slash creation key",
      () => `${organizationId}/templates/${createSafeId<"template">()}.docx/`,
    ],
    [
      "cross-organization template",
      () =>
        `${organizationId}/templates/${otherTemplateId}/write-${uuid()}.docx`,
    ],
    [
      "missing template",
      () =>
        `${organizationId}/templates/${createSafeId<"template">()}/write-${uuid()}.docx`,
    ],
    [
      "legacy version key",
      () => `${organizationId}/templates/${templateId}/v2.docx`,
    ],
    [
      "arbitrary organization prefix",
      () => `${organizationId}/style-sets/${templateId}/write-${uuid()}.docx`,
    ],
    [
      "nested candidate key",
      () =>
        `${organizationId}/templates/${templateId}/write-${uuid()}.docx/extra`,
    ],
    [
      "trailing-slash candidate key",
      () => `${organizationId}/templates/${templateId}/write-${uuid()}.docx/`,
    ],
  ])("rejects a %s", async (_label, key) => {
    const result = await reserve(key());

    expect(Result.isError(result)).toBeTrue();
    if (Result.isError(result)) {
      expect(result.error._tag).toBe("DatabaseRlsError");
    }
  });

  test("the stamped writer can settle an intent after its template is removed", async () => {
    const reservation = await reserve(
      `${organizationId}/templates/${templateId}/write-${uuid()}.docx`,
    );
    if (Result.isError(reservation)) {
      throw reservation.error;
    }
    const intentId = reservation.value.at(0);
    if (intentId === undefined) {
      panic("Expected one cleanup intent");
    }

    await testDb.delete(templates).where(eq(templates.id, templateId));
    const foreignSettlement = await settleObjectCleanupIntentsAfterWriter({
      intentIds: [intentId],
      objectState: "object-deleted",
      safeDb: otherWriterSafeDb,
    });
    expect(Result.isError(foreignSettlement)).toBeTrue();

    const settled = await settleObjectCleanupIntentsAfterWriter({
      intentIds: [intentId],
      objectState: "object-deleted",
      safeDb: scopedSafeDb,
    });

    expect(Result.isOk(settled)).toBeTrue();
    const rows = await testDb
      .select({ id: bufferObjectCleanupIntents.id })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.id, intentId));
    expect(rows).toEqual([]);
  });
});
