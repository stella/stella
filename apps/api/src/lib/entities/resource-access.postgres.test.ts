import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { fields } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { resourcesAreVisible } from "@/api/lib/entities/resource-access";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const KINDS = ["entity", "entityVersion", "field"] as const;

/** One document of the matter, by each kind of id a request can name it by. */
const readIds = async ({ scopedDb, target }: EntityWorkflow) => {
  const field = await scopedDb(
    async (tx) =>
      await tx
        .select({ id: fields.id })
        .from(fields)
        .where(eq(fields.entityVersionId, target.currentVersionId))
        .limit(1),
  );
  return {
    entity: target.id,
    entityVersion: target.currentVersionId,
    field: field.at(0)?.id ?? panic("Fixture document has no field"),
  } satisfies Record<(typeof KINDS)[number], string>;
};

const prepare = async (matter: EntityWorkflow) => ({
  ...matter,
  ids: await readIds(matter),
});

type Matter = Awaited<ReturnType<typeof prepare>>;

/** Two organizations, each with a member and a matter of its own. */
const withTwoMatters = async (
  run: (own: Matter, foreign: Matter) => Promise<void>,
) => {
  const databaseUrl =
    process.env["DATABASE_URL"] ?? panic("Postgres test requires DATABASE_URL");
  await withEntityWorkflow(databaseUrl, async (own) => {
    await withEntityWorkflow(databaseUrl, async (foreign) => {
      await run(await prepare(own), await prepare(foreign));
    });
  });
};

const listOf = (kind: (typeof KINDS)[number]) =>
  v.object({
    entries: v.array(
      v.union([
        v.object({ id: resourceIdSchema(kind) }),
        v.object({ name: v.string() }),
      ]),
    ),
  });

const seesAll = async (
  scopedDb: ScopedDb,
  kind: (typeof KINDS)[number],
  ids: readonly string[],
) =>
  await resourcesAreVisible({
    scopedDb,
    inputs: [
      {
        schema: listOf(kind),
        value: {
          entries: [...ids.map((id) => ({ id })), { name: "Ordinary" }],
        },
      },
    ],
  });

describe.skipIf(!enabled)("which ids a request may name on PostgreSQL", () => {
  for (const kind of KINDS) {
    test(`a member reaches ${kind} ids of their own matter only`, async () => {
      await withTwoMatters(async (own, foreign) => {
        const mine = own.ids[kind];
        const theirs = foreign.ids[kind];
        // The other organization's member does reach it, so it exists.
        expect(await seesAll(foreign.scopedDb, kind, [theirs])).toBe(true);

        expect(await seesAll(own.scopedDb, kind, [mine])).toBe(true);
        expect(await seesAll(own.scopedDb, kind, [mine, mine])).toBe(true);
        expect(await seesAll(own.scopedDb, kind, [theirs])).toBe(false);
        // One hidden id refuses the whole request, wherever it stands.
        expect(await seesAll(own.scopedDb, kind, [mine, theirs])).toBe(false);
        expect(await seesAll(own.scopedDb, kind, [theirs, mine])).toBe(false);
        expect(
          await seesAll(own.scopedDb, kind, [mine, createSafeId<"entity">()]),
        ).toBe(false);
      });
    });
  }

  test("a colleague outside the matter reaches none of its ids", async () => {
    await withTwoMatters(async (own) => {
      const outside = createScopedDb(
        own.database,
        [],
        own.organizationId,
        own.userId,
      );
      for (const kind of KINDS) {
        expect(await seesAll(outside, kind, [own.ids[kind]])).toBe(false);
      }
    });
  });

  test("a hidden id beside a visible one of another kind refuses the request", async () => {
    await withTwoMatters(async (own, foreign) => {
      const reaches = async (hidden: (typeof KINDS)[number] | null) =>
        await resourcesAreVisible({
          scopedDb: own.scopedDb,
          inputs: KINDS.map((kind) => ({
            schema: v.object({ id: resourceIdSchema(kind) }),
            value: { id: (kind === hidden ? foreign : own).ids[kind] },
          })),
        });
      expect(await reaches(null)).toBe(true);
      expect(await Promise.all(KINDS.map(reaches))).toEqual([
        false,
        false,
        false,
      ]);
    });
  });

  test("a request without ids of existing rows never opens the database", async () => {
    expect(
      await resourcesAreVisible({
        scopedDb: async () => panic("Nothing to look up"),
        inputs: [
          {
            schema: v.object({
              name: v.string(),
              target: resourceIdSchema("entity", { usage: "creation" }),
            }),
            value: { name: "Ordinary", target: createSafeId<"entity">() },
          },
        ],
      }),
    ).toBe(true);
  });

  test("an endpoint answers not found for a hidden id and never runs", async () => {
    await withTwoMatters(async (own, foreign) => {
      const ran: string[] = [];
      const endpoint = createSafeRootHandler(
        {
          effect: "read",
          contract: "patch",
          accountAccess: ACCOUNT_ACCESS.sandbox,
          permissions: { workspace: ["read"] },
          mcp: { type: "internal", reason: "ui_navigation_state" },
          params: v.object({ entityId: resourceIdSchema("entity") }),
        },
        async function* ({ params }) {
          ran.push(params.entityId);
          return Result.ok({ name: "Ordinary task" });
        },
      );
      const open = async (entityId: Matter["ids"]["entity"]) =>
        await endpoint.handler(
          createTestHandlerContext<Parameters<typeof endpoint.handler>[0]>({
            ...own.context(
              new Request("https://example.test/v1/entities"),
              "/v1/entities/:workspaceId/entity/:entityId",
            ),
            audit: NO_AUDIT,
            params: { entityId },
          }),
        );

      const missing = { code: 404, response: { message: "Not found" } };
      expect(await open(foreign.ids.entity)).toMatchObject(missing);
      expect(await open(createSafeId<"entity">())).toMatchObject(missing);
      expect(ran).toEqual([]);
      expect(await open(own.ids.entity)).toEqual({ name: "Ordinary task" });
      expect(ran).toEqual([own.ids.entity]);
    });
  });

  test("the task tools check the task they are given", async () => {
    const { getStaticMcpToolDefinition } =
      await import("@/api/mcp/static-tool-definitions");
    await withTwoMatters(async (own, foreign) => {
      // Each tool names the task by the input it takes: a list read by `ids`.
      const taskInputs = {
        list_tasks: (id: string) => ({ ids: [id] }),
        save_task: (id: string) => ({ task_id: id }),
        delete_task: (id: string) => ({ task_id: id }),
      };
      for (const [name, input] of Object.entries(taskInputs)) {
        const definition =
          getStaticMcpToolDefinition(name) ?? panic(`No tool ${name}`);
        // What the caller is shown says nothing about the check.
        expect(JSON.stringify(definition.inputSchema)).not.toContain(
          "x-stella-resource-kind",
        );
        const reaches = async (id: string) =>
          await resourcesAreVisible({
            scopedDb: own.scopedDb,
            inputs: [
              {
                schema:
                  "inputSchemaSource" in definition
                    ? definition.inputSchemaSource
                    : definition.inputSchema,
                value: input(id),
              },
            ],
          });
        expect(await reaches(foreign.ids.entity)).toBe(false);
        expect(await reaches(own.ids.entity)).toBe(true);
      }
    });
  });
});
