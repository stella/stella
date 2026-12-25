import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import { LIST_PURPOSES } from "@stll/api-contract/list-purposes";
import type { ListPurpose } from "@stll/api-contract/list-purposes";
import { chunk } from "@stll/concurrency/chunk";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import {
  entities,
  legalListFactDetails,
  legalListItemReviews,
  legalListItems,
  legalLists,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { unwrapStatus } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  fixturePerson,
  withListFixture,
} from "@/api/tests/helpers/list-fixture";
import type { ListFixture } from "@/api/tests/helpers/list-fixture";
import { explainRoot, planNodes } from "@/api/tests/query-plans/plan-walker";

import createList from "./create";
import getList from "./get";
import listItems from "./items/list";
import reviewItem from "./items/reviews/update";
import listLists from "./list";

const testState = createTestState({ file: import.meta.path, config: env });

type DatedItem = {
  name: string;
  occurredOn: string | null;
  dueDate: string | null;
};

/** In list order; `DATE_ORDER` is the same items by date. */
const DATED_ITEMS: readonly DatedItem[] = [
  { name: "undated first", occurredOn: null, dueDate: null },
  { name: "due in May", occurredOn: null, dueDate: "2025-05-01" },
  { name: "March, first", occurredOn: "2025-03-10", dueDate: null },
  { name: "undated second", occurredOn: null, dueDate: null },
  { name: "March, due", occurredOn: null, dueDate: "2025-03-10" },
  {
    name: "January, due late",
    occurredOn: "2025-01-02",
    dueDate: "2026-12-31",
  },
  { name: "March, last", occurredOn: "2025-03-10", dueDate: "2024-01-01" },
  { name: "undated third", occurredOn: null, dueDate: null },
];
const DATE_ORDER = [
  "January, due late",
  "March, first",
  "March, due",
  "March, last",
  "due in May",
  "undated first",
  "undated second",
  "undated third",
];

const PLAN_ITEMS = 2000;
const dayAt = (index: number) =>
  new Date(Date.UTC(2020, 0, 1 + (index % 1500))).toISOString().slice(0, 10);

/** Stores every third undated item without a detail row. */
const seedDatedItems = async (
  db: ListFixture["db"],
  { workspaceId }: ListFixture["matter"],
  dated: readonly DatedItem[],
) => {
  const listId = createSafeId<"legalList">();
  await db
    .insert(legalLists)
    .values({ id: listId, workspaceId, name: "Chronology" });
  const items = dated.map((item, index) => ({
    ...item,
    id: createSafeId<"entity">(),
    position: String(index).padStart(6, "0"),
    hasDetails: item.occurredOn !== null || index % 3 === 0,
  }));
  for (const batch of chunk(items, 1000)) {
    // db-await-in-loop: one statement cannot carry the parameters of a long list.
    await db.insert(entities).values(
      batch.map(({ id, name, dueDate }) => ({
        id,
        workspaceId,
        kind: "task" as const,
        listItemType: LIST_ITEM_TYPE.FACT,
        name,
        dueDate,
      })),
    );
    await db.insert(legalListItems).values(
      batch.map(({ id, position }) => ({
        entityId: id,
        workspaceId,
        listId,
        position,
      })),
    );
    await db.insert(legalListFactDetails).values(
      batch
        .filter(({ hasDetails }) => hasDetails)
        .map(({ id, occurredOn }) => ({
          itemEntityId: id,
          workspaceId,
          listId,
          occurredOn,
          occurredOnPrecision: occurredOn === null ? null : ("day" as const),
        })),
    );
  }
  return listId;
};

type ItemsQuery = {
  order?: "position" | "date" | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
};

type ItemsRequestOptions = Pick<ListFixture, "context" | "matter"> & {
  listId: SafeId<"legalList">;
  query: ItemsQuery;
};

const itemsRequest = ({
  context,
  matter,
  listId,
  query,
}: ItemsRequestOptions) =>
  createTestHandlerContext<Parameters<typeof listItems.handler>[0]>({
    ...context(matter, fixturePerson(matter, 0)),
    params: { workspaceId: matter.workspaceId, listId },
    query,
  });

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "list purpose, verification and order on PostgreSQL",
  () => {
    test("a list keeps the purpose it was created with, and says so when there is none", async () => {
      await withListFixture(
        testState,
        async ({ db, matter, other, context, audited }) => {
          const owner = fixturePerson(matter, 0);
          const create = async (purpose?: ListPurpose) => {
            const created = await createList.handler(
              createTestHandlerContext<
                Parameters<typeof createList.handler>[0]
              >({
                ...context(matter, owner),
                request: new Request("https://example.test/v1/lists", {
                  method: "PUT",
                  headers: { "Idempotency-Key": Bun.randomUUIDv7() },
                }),
                body: {
                  name: purpose ?? "Unstated",
                  ...(purpose === undefined ? {} : { purpose }),
                },
              }),
            );
            return "id" in created
              ? created.id
              : panic(`List not created: ${JSON.stringify(created)}`);
          };
          const expected = new Map<SafeId<"legalList">, ListPurpose | null>();
          for (const purpose of LIST_PURPOSES) {
            expected.set(await create(purpose), purpose);
          }
          const unstated = await create();
          expected.set(unstated, null);
          expect(audited).toEqual(
            [...expected.values()].map((purpose) => ({
              created: {
                old: null,
                new: {
                  name: purpose ?? "Unstated",
                  description: null,
                  purpose,
                  status: "active",
                },
              },
            })),
          );

          const listedBy = async (
            scope: typeof matter,
            person: { id: SafeId<"user"> },
          ) =>
            await listLists.handler(
              createTestHandlerContext<Parameters<typeof listLists.handler>[0]>(
                {
                  ...context(scope, person),
                  query: {},
                },
              ),
            );
          const listed = await listedBy(matter, owner);
          if (!("items" in listed)) {
            panic("Lists must be readable in their matter");
          }
          expect(
            new Map(listed.items.map(({ id, purpose }) => [id, purpose])),
          ).toEqual(expected);

          for (const [id, purpose] of expected) {
            const read = await getList.handler(
              createTestHandlerContext<Parameters<typeof getList.handler>[0]>({
                ...context(matter, owner),
                params: {
                  workspaceId: matter.workspaceId,
                  listId: id,
                },
              }),
            );
            expect(read).toMatchObject({ id, purpose });
            // The same address asked from another matter holds nothing.
            expect(
              unwrapStatus(
                await getList.handler(
                  createTestHandlerContext<
                    Parameters<typeof getList.handler>[0]
                  >({
                    ...context(other, fixturePerson(other, 0)),
                    params: {
                      workspaceId: matter.workspaceId,
                      listId: id,
                    },
                  }),
                ),
              ).code,
            ).toBe(404);
          }
          expect(await listedBy(other, fixturePerson(other, 0))).toMatchObject({
            items: [],
          });

          // The database holds the closed set itself.
          const refused = await rejectionOf(
            db.$client.unsafe(
              "UPDATE legal_lists SET purpose = 'chronology' WHERE id = $1",
              [unstated],
            ),
          );
          expect(refused).toMatchObject({
            constraint: "legal_lists_purpose_check",
          });
        },
      );
    }, 120_000); // timeout: exercises list creation and reads against real PostgreSQL

    test("a verified item names its last checker, and only while it is verified", async () => {
      await withListFixture(
        testState,
        async ({ db, matter, other, context }) => {
          const [anna, boris, unnamed] = [0, 1, 2].map((index) =>
            fixturePerson(matter, index),
          );
          if (!anna || !boris || !unnamed) {
            panic("Fixture people missing");
          }
          const { workspaceId } = matter;
          const listId = createSafeId<"legalList">();
          await db
            .insert(legalLists)
            .values({ id: listId, workspaceId, name: "Chronology" });
          const items = Array.from({ length: 5 }, (_, index) => ({
            id: createSafeId<"entity">(),
            position: String(index),
          }));
          await db.insert(entities).values(
            items.map(({ id, position }) => ({
              id,
              workspaceId,
              kind: "task" as const,
              listItemType: LIST_ITEM_TYPE.FACT,
              name: `Fact ${position}`,
            })),
          );
          await db.insert(legalListItems).values(
            items.map(({ id, position }) => ({
              entityId: id,
              workspaceId,
              listId,
              position,
            })),
          );
          const itemAt = (index: number) =>
            items.at(index)?.id ?? panic("Fixture item missing");
          const review = async (
            index: number,
            by: { id: SafeId<"user"> },
            decision: string,
          ) => {
            const recorded = await reviewItem.handler(
              createTestHandlerContext<
                Parameters<typeof reviewItem.handler>[0]
              >({
                ...context(matter, by),
                request: new Request("https://example.test/v1/lists/reviews", {
                  method: "PATCH",
                }),
                body: { listId, itemEntityId: itemAt(index), decision },
              }),
            );
            const id =
              "id" in recorded
                ? recorded.id
                : panic(`Review not recorded: ${JSON.stringify(recorded)}`);
            const [stored] = await db
              .select({ at: legalListItemReviews.createdAt })
              .from(legalListItemReviews)
              .where(eq(legalListItemReviews.id, id));
            return stored?.at ?? panic("Recorded review must be stored");
          };
          const readBy = async (
            scope: typeof matter,
            person: { id: SafeId<"user"> },
            limit?: number,
          ) =>
            await listItems.handler(
              createTestHandlerContext<Parameters<typeof listItems.handler>[0]>(
                {
                  ...context(scope, person),
                  params: { workspaceId, listId },
                  query: limit === undefined ? {} : { limit },
                },
              ),
            );
          const verified = async () => {
            const page = await readBy(matter, anna);
            if (!("items" in page)) {
              return panic("Items must be readable in their matter");
            }
            expect(page.items.map(({ id }) => id)).toEqual(
              items.map(({ id }) => id),
            );
            return page.items.map((item) => item.verified);
          };
          const nobody = [null, null, null, null, null];
          expect(await verified()).toEqual(nobody);

          const annaChecked = {
            at: await review(0, anna, "verified"),
            by: { type: "member" as const, id: anna.id, name: "Anna Dvorak" },
          };
          const borisChecked = {
            at: await review(1, boris, "verified"),
            by: { type: "member" as const, id: boris.id, name: "Boris Klein" },
          };
          const unnamedChecked = {
            at: await review(2, unnamed, "verified"),
            by: {
              type: "member" as const,
              id: unnamed.id,
              name: unnamed.email,
            },
          };
          await review(3, boris, "changes_requested");
          expect(await verified()).toEqual([
            annaChecked,
            borisChecked,
            unnamedChecked,
            null,
            null,
          ]);

          // A later decision against the item takes the name with it, and the
          // next verification is the one that counts.
          for (const decision of ["changes_requested", "rejected"]) {
            await review(0, boris, decision);
            expect((await verified()).at(0)).toBeNull();
          }
          const again = await review(0, boris, "verified");
          expect((await verified()).at(0)).toEqual({
            ...borisChecked,
            at: again,
          });

          // One statement reads the page, however many items it holds.
          const statements = async (limit: number) =>
            await runWithMeasuredQueryCounter(async (counter) => {
              await readBy(matter, anna, limit);
              return counter.count;
            });
          expect(await statements(5)).toBe(await statements(1));

          // Membership gone, then the account: the check and its time stay.
          await db
            .delete(member)
            .where(
              and(
                eq(member.userId, boris.id),
                eq(member.organizationId, matter.organizationId),
              ),
            );
          const former = {
            at: borisChecked.at,
            by: { type: "former" as const },
          };
          expect((await verified()).at(1)).toEqual(former);
          await db.delete(user).where(eq(user.id, boris.id));
          expect(await verified()).toEqual([
            { at: again, by: { type: "former" as const } },
            former,
            unnamedChecked,
            null,
            null,
          ]);

          expect(
            unwrapStatus(await readBy(other, fixturePerson(other, 0))).code,
          ).toBe(404);
        },
      );
    }, 120_000); // timeout: exercises reviews and item reads against real PostgreSQL

    test("items page by date across equal and missing dates, in either order's own cursor", async () => {
      await withListFixture(testState, async ({ db, matter, context }) => {
        const listId = await seedDatedItems(db, matter, DATED_ITEMS);
        const read = async (query: ItemsQuery) =>
          await listItems.handler(
            itemsRequest({ context, matter, listId, query }),
          );
        const page = async (query: ItemsQuery) => {
          const result = await read(query);
          return "items" in result
            ? result
            : panic(`Items not read: ${JSON.stringify(result)}`);
        };
        const names = (items: { name: string }[]) =>
          items.map(({ name }) => name);
        const listOrder = DATED_ITEMS.map(({ name }) => name);
        const orders = [
          { order: undefined, expected: listOrder },
          { order: "position", expected: listOrder },
          { order: "date", expected: DATE_ORDER },
        ] as const;
        for (const { order, expected } of orders) {
          const full = await page({ order });
          expect(names(full.items)).toEqual([...expected]);
          expect(full.nextCursor).toBeNull();
          for (const limit of [1, 2, 3]) {
            const walked: string[] = [];
            let cursor: string | undefined;
            do {
              // db-await-in-loop: each page starts at the cursor the last one returned.
              const next = await page({ order, limit, cursor });
              expect(next.items.length).toBeLessThanOrEqual(limit);
              walked.push(...names(next.items));
              cursor = next.nextCursor ?? undefined;
            } while (cursor !== undefined && walked.length < 50);
            expect(walked).toEqual([...expected]);
          }
        }

        // Both a dated and an undated boundary belong to their own order.
        for (const limit of [1, DATED_ITEMS.length - 1]) {
          for (const [made, used] of [
            ["position", "date"],
            ["date", "position"],
            ["date", undefined],
          ] as const) {
            const { nextCursor } = await page({ order: made, limit });
            const refused = await read({
              order: used,
              cursor: nextCursor ?? panic("A further page must exist"),
            });
            expect(unwrapStatus(refused)).toMatchObject({
              code: 400,
              value: { message: "Invalid cursor" },
            });
          }
        }
      });
    }, 120_000); // timeout: walks every page against real PostgreSQL

    test("a page by date looks up sources and reviews for that page only", async () => {
      await withListFixture(
        testState,
        async ({ db, matter, context, captured }) => {
          const listId = await seedDatedItems(
            db,
            matter,
            Array.from({ length: PLAN_ITEMS }, (_, index) => ({
              name: `Item ${index}`,
              occurredOn: index % 3 === 0 ? dayAt(index) : null,
              dueDate: index % 3 === 1 ? dayAt(index) : null,
            })),
          );
          await db.execute(
            sql`ANALYZE entities, legal_list_items, legal_list_fact_details, legal_list_item_sources, legal_list_item_reviews`,
          );
          captured.length = 0;
          const limit = 10;
          await listItems.handler(
            itemsRequest({
              context,
              matter,
              listId,
              query: { order: "date", limit },
            }),
          );
          const statement =
            captured.find(({ query }) => query.includes("coalesce(")) ??
            panic("The page statement was not captured");
          // Explained as the request ran it: same role, row policies included.
          const explained = (
            await context(matter, fixturePerson(matter, 0)).safeDb((tx) =>
              tx.execute(
                sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sql.join(
                  statement.query
                    .split(/\$(\d+)/u)
                    .map((part, index) =>
                      index % 2 === 0
                        ? sql.raw(part)
                        : sql`${statement.params.at(Number(part) - 1)}`,
                    ),
                )}`,
                "objects",
              ),
            )
          ).unwrap();
          const nodes = planNodes(explainRoot(explained));
          for (const relation of [
            "legal_list_item_sources",
            "legal_list_item_reviews",
          ]) {
            const loops = nodes
              .filter((node) => node["Relation Name"] === relation)
              .map((node) => Number(node["Actual Loops"]));
            expect(loops.length).toBeGreaterThan(0);
            expect(Math.max(...loops)).toBeLessThanOrEqual(limit + 1);
          }
        },
      );
    }, 120_000); // timeout: seeds a long list and explains its page on real PostgreSQL
  },
);
