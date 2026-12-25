import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import {
  CATEGORY_LIMIT_REACHED_CODE,
  CATEGORY_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract/error";

import { clauseCategories, templateCategories } from "@/api/db/schema";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import {
  type DefinitionFixture,
  withOverlappingWrites,
} from "@/api/tests/helpers/definition-workflow";

const trees = {
  clause: {
    table: clauseCategories,
    resource: AUDIT_RESOURCE_TYPE.CLAUSE_CATEGORY,
    limit: LIMITS.clauseCategoriesCount,
  },
  template: {
    table: templateCategories,
    resource: AUDIT_RESOURCE_TYPE.TEMPLATE,
    limit: LIMITS.templateCategoriesCount,
  },
};
type Tree = keyof typeof trees;

const seed = async (
  { db, organizationId }: DefinitionFixture,
  tree: Tree,
  count: number,
) => {
  const names = Array.from({ length: count }, (_, i) => ({
    organizationId,
    name: `Agreement group ${i + 1}`,
    sortOrder: i + 1,
    description: null,
    parentId: null,
  }));
  if (tree === "clause") {
    const rows = names.map((row) => ({
      ...row,
      id: createSafeId<"clauseCategory">(),
    }));
    await db.insert(clauseCategories).values(rows);
    return rows;
  }
  const rows = names.map((row) => ({
    ...row,
    id: createSafeId<"templateCategory">(),
  }));
  await db.insert(templateCategories).values(rows);
  return rows;
};

const admission = async (fixture: DefinitionFixture, tree: Tree) => {
  const { db, organizationId, actorUserId, events, pending } = fixture;
  const { table, resource, limit } = trees[tree];
  const rows = await seed(fixture, tree, limit - 1);
  const parent = rows.at(0) ?? panic("Missing category parent");
  const body = {
    parentId: parent.id,
    name: "Extensions",
    description: "Renewal agreements",
  };
  const expected = (id: string) => ({ ...body, id, sortOrder: 0 });
  const scope = eq(table.organizationId, organizationId);
  return {
    body,
    scenario: {
      read: async () => {
        await Promise.all(pending);
        return {
          rows: new Set(
            await db
              .select({
                organizationId: table.organizationId,
                id: table.id,
                name: table.name,
                description: table.description,
                parentId: table.parentId,
                sortOrder: table.sortOrder,
              })
              .from(table)
              .where(scope),
          ),
          events: await events(),
        };
      },
      before: { rows: new Set([...rows]), events: [] },
      seededIds: rows.map((row) => row.id),
      createdResponse: {
        idKey: "id",
        expected,
        readStoredTimestamps: async (id: string) => {
          const key =
            tree === "clause"
              ? v.parse(resourceIdSchema("clauseCategory"), id)
              : v.parse(resourceIdSchema("templateCategory"), id);
          return (
            (
              await db
                .select({ createdAt: table.createdAt })
                .from(table)
                .where(and(scope, eq(table.id, key)))
            ).at(0) ?? panic("Missing category timestamp")
          );
        },
      },
      created: (id: string) => ({
        rows: new Set([...rows, { ...expected(id), organizationId }]),
        events: [
          {
            userId: actorUserId,
            resourceId: id,
            resourceType: resource,
            action: AUDIT_ACTION.CREATE,
          },
        ],
      }),
    },
  };
};

type Actions<Input> = {
  tree: Tree;
  create: (input: Input) => Promise<unknown>;
  input: (
    context: DefinitionFixture["context"],
    body: { name: string; parentId: string; description?: string },
    compete?: () => Promise<unknown>,
  ) => Input;
  remove: (
    context: DefinitionFixture["context"],
    id: string,
    compete: () => Promise<unknown>,
  ) => Promise<unknown>;
};

export const withCategoryCreation = async <Input>(
  databaseUrl: string,
  run: (
    scenario: Awaited<ReturnType<typeof admission>>["scenario"] & {
      refused: Input;
      refusal: { code: number; response: { code: string; message: string } };
      retry: () => Input;
      replay: "stored-response";
    },
  ) => Promise<void>,
  { tree, create, input, remove }: Actions<Input>,
) => {
  await withOverlappingWrites(databaseUrl, async (fixture) => {
    const parent =
      (await seed(fixture, tree, 1)).at(0) ?? panic("Missing retired parent");
    const { context, pending, db, organizationId } = fixture;
    deepStrictEqual(
      await remove(
        context,
        parent.id,
        async () =>
          await create(
            input(context, { name: "Assignments", parentId: parent.id }),
          ),
      ),
      {},
    );
    const [reply] = await Promise.all(pending);
    deepStrictEqual(unwrapStatus(reply), {
      code: 404,
      value: {
        code: CATEGORY_NOT_FOUND_ERROR_CODE,
        message: "Parent category not found",
      },
    });
    const { table } = trees[tree];
    deepStrictEqual(
      await db
        .select({ id: table.id })
        .from(table)
        .where(eq(table.organizationId, organizationId)),
      [],
    );
    deepStrictEqual(
      (await fixture.events()).map((event) => event.action),
      [AUDIT_ACTION.DELETE],
    );
  });
  await withOverlappingWrites(databaseUrl, async (fixture) => {
    const { context, pending } = fixture;
    const { body, scenario } = await admission(fixture, tree);
    const missing =
      tree === "clause"
        ? createSafeId<"clauseCategory">()
        : createSafeId<"templateCategory">();
    await run({
      ...scenario,
      refused: input(context, { ...body, parentId: missing }),
      refusal: {
        code: 404,
        response: {
          code: CATEGORY_NOT_FOUND_ERROR_CODE,
          message: "Parent category not found",
        },
      },
      retry: () =>
        input(
          context,
          body,
          async () =>
            await create(input(context, { ...body, name: "Assignments" })),
        ),
      replay: "stored-response",
    });
    const [reply] = await Promise.all(pending);
    deepStrictEqual(unwrapStatus(reply), {
      code: 400,
      value: {
        code: CATEGORY_LIMIT_REACHED_CODE,
        message: "Category limit reached",
      },
    });
  });
};
