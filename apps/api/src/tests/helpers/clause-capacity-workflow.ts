import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { CLAUSE_LIMIT_ERROR_CODE } from "@stll/api-contract/error";

import { clauseCategories, clauses, clauseVersions } from "@/api/db/schema";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedClauseId } from "@/api/lib/safe-id-boundaries";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";

const admission = async ({
  db,
  actorUserId,
  organizationId,
  events,
  pending,
  context,
}: DefinitionFixture) => {
  const rows = Array.from(
    { length: LIMITS.clausesPerOrganization - 1 },
    (_, index) => ({
      id: createSafeId<"clause">(),
      title: `Delivery schedule ${index + 1}`,
      categoryId: null,
      body: [{ text: `Delivery under schedule ${index + 1}.` }],
      currentVersion: 1,
    }),
  );
  const categories = Array.from(
    { length: LIMITS.clauseCategoriesCount },
    (_, index) => ({
      id: createSafeId<"clauseCategory">(),
      organizationId,
      // Case-insensitive name matching must not collapse two occupied slots.
      name: index === 0 ? "DELIVERY 1" : `Delivery ${index}`,
    }),
  );
  await db.insert(clauseCategories).values(categories);
  await db
    .insert(clauses)
    .values(
      rows.map((row) => ({ ...row, organizationId, createdBy: actorUserId })),
    );
  const scope = eq(clauses.organizationId, organizationId);
  const title = "Notice";
  const body = [{ text: "Notice must be given in writing." }];
  const expected = { title, body, categoryId: null, currentVersion: 1 };
  const read = async () => {
    await Promise.all(pending);
    const saved = await db
      .select({
        id: clauses.id,
        title: clauses.title,
        categoryId: clauses.categoryId,
        body: clauses.body,
        currentVersion: clauses.currentVersion,
      })
      .from(clauses)
      .where(scope);
    const versions = await db
      .select({
        clauseId: clauseVersions.clauseId,
        version: clauseVersions.version,
        body: clauseVersions.body,
      })
      .from(clauseVersions)
      .where(eq(clauseVersions.organizationId, organizationId));
    const categoryRows = await db
      .select({
        id: clauseCategories.id,
        name: clauseCategories.name,
        organizationId: clauseCategories.organizationId,
      })
      .from(clauseCategories)
      .where(eq(clauseCategories.organizationId, organizationId));
    return {
      rows: new Set(saved),
      versions,
      events: await events(),
      categories: new Set(categoryRows),
    };
  };
  const before = {
    rows: new Set(rows),
    versions: [],
    events: [],
    categories: new Set(categories),
  };
  const created = (id: string) => ({
    ...before,
    rows: new Set([...rows, { ...expected, id }]),
    versions: [{ clauseId: id, version: 1, body }],
    events: [
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
        resourceId: id,
        userId: actorUserId,
      },
    ],
  });
  const readStoredTimestamps = async (id: string) =>
    (
      await db
        .select({ createdAt: clauses.createdAt })
        .from(clauses)
        .where(and(scope, eq(clauses.id, brandPersistedClauseId(id))))
    ).at(0) ?? panic("Missing created clause");
  return {
    context,
    title,
    body,
    read,
    before,
    created,
    readStoredTimestamps,
    seededIds: rows.map((row) => row.id),
  };
};

export const withClauseCapacity = async (
  databaseUrl: string,
  run: (input: Awaited<ReturnType<typeof admission>>) => Promise<void>,
) =>
  await withOverlappingWrites(databaseUrl, async (fixture) => {
    await run(await admission(fixture));
    const [competing] = await Promise.all(fixture.pending);
    deepStrictEqual(unwrapStatus(competing), {
      code: 400,
      value: { code: CLAUSE_LIMIT_ERROR_CODE, message: "Clause limit reached" },
    });
  });
