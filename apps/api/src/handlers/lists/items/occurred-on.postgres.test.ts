import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import type { ListItemType } from "@stll/api-contract/entity-options";
import { createTestState } from "@stll/test-state";

import { entities, legalListFactDetails, legalLists } from "@/api/db/schema";
import { env } from "@/api/env";
import { createTaskForFeatures } from "@/api/handlers/tasks/create";
import updateTask from "@/api/handlers/tasks/update";
import { unwrapStatus } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  fixturePerson,
  withListFixture,
} from "@/api/tests/helpers/list-fixture";
import type { ListFixture } from "@/api/tests/helpers/list-fixture";

import updateFactDetails from "./fact-details/update";
import listItems from "./list";
import updateItem from "./update";

const testState = createTestState({ file: import.meta.path, config: env });
const createTask = createTaskForFeatures({
  governedWorkflow: false,
  legalLists: true,
});

type CreateBody = Parameters<typeof createTask.handler>[0]["body"];
type UpdateBody = Parameters<typeof updateItem.handler>[0]["body"];
type DetailsBody = Parameters<typeof updateFactDetails.handler>[0]["body"];
type TaskBody = Parameters<typeof updateTask.handler>[0]["body"];

const itemRequests = async ({ db, matter, context }: ListFixture) => {
  const owner = fixturePerson(matter, 0);
  const { workspaceId } = matter;
  const listId = createSafeId<"legalList">();
  await db
    .insert(legalLists)
    .values({ id: listId, workspaceId, name: "Chronology" });
  const request = (method: string) =>
    new Request("https://example.test/v1/items", {
      method,
      // Only the create replays a repeated request; the edits refuse a key.
      headers:
        method === "PUT" ? { "Idempotency-Key": Bun.randomUUIDv7() } : {},
    });
  const create = async (body: Omit<CreateBody, "name"> & { name: string }) =>
    await createTask.handler(
      createTestHandlerContext<Parameters<typeof createTask.handler>[0]>({
        ...context(matter, owner),
        request: request("PUT"),
        body,
      }),
    );
  const add = async (
    name: string,
    listItemType: ListItemType,
    occurredOn?: CreateBody["occurredOn"],
  ) => {
    const created = await create({
      name,
      listItemType,
      listId,
      listPosition: name,
      ...(occurredOn === undefined ? {} : { occurredOn }),
    });
    return "entityId" in created
      ? created.entityId
      : panic(`Item not created: ${JSON.stringify(created)}`);
  };
  const setDate = async (
    body: Omit<UpdateBody, "listId">,
    scope: ListFixture["matter"] = matter,
  ) =>
    await updateItem.handler(
      createTestHandlerContext<Parameters<typeof updateItem.handler>[0]>({
        ...context(scope, fixturePerson(scope, 0)),
        request: request("PATCH"),
        body: { listId, ...body },
      }),
    );
  const setDetails = async (body: Omit<DetailsBody, "listId">) =>
    await updateFactDetails.handler(
      createTestHandlerContext<Parameters<typeof updateFactDetails.handler>[0]>(
        {
          ...context(matter, owner),
          request: request("PATCH"),
          body: { listId, ...body },
        },
      ),
    );
  const changeType = async (
    taskId: SafeId<"entity">,
    listItemType: ListItemType,
  ) => {
    const body: TaskBody = { taskId, listItemType };
    const changed = await updateTask.handler(
      createTestHandlerContext<Parameters<typeof updateTask.handler>[0]>({
        ...context(matter, owner),
        request: request("PATCH"),
        body,
      }),
    );
    expect(changed).not.toHaveProperty("code");
  };
  const read = async (order: "position" | "date" = "date") => {
    const page = await listItems.handler(
      createTestHandlerContext<Parameters<typeof listItems.handler>[0]>({
        ...context(matter, owner),
        params: { workspaceId, listId },
        query: { order },
      }),
    );
    return "items" in page
      ? page.items
      : panic(`Items not read: ${JSON.stringify(page)}`);
  };
  const shown = async (id: SafeId<"entity">) =>
    (await read()).find((item) => item.id === id)?.factDetails;
  return {
    listId,
    create,
    add,
    setDate,
    setDetails,
    changeType,
    read,
    shown,
  };
};

const dateAlone = (
  occurredOn: string,
  occurredOnPrecision: "day" | "month" | "year",
) => ({
  occurredOn,
  occurredOnPrecision,
  evidenceKind: null,
  medium: null,
  confidence: null,
  interpretationNote: null,
});

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "when a list item happened, on PostgreSQL",
  () => {
    test("an event is created with its date, sorted by it, moved and cleared", async () => {
      await withListFixture(testState, async (fixture) => {
        const { db, matter, other, audited } = fixture;
        const { add, create, setDate, read, shown, listId } =
          await itemRequests(fixture);
        const undated = await add("a undated", LIST_ITEM_TYPE.EVENT);
        const meeting = await add("b meeting", LIST_ITEM_TYPE.EVENT, {
          date: "2025-03-14",
          precision: "month",
        });
        const signing = await add("c signing", LIST_ITEM_TYPE.FACT, {
          date: "2025-02-01",
          precision: "day",
        });
        const task = await add("d reply", LIST_ITEM_TYPE.TASK);
        const order = async () => (await read()).map(({ id }) => id);
        expect(await order()).toEqual([signing, meeting, undated, task]);
        expect(await shown(meeting)).toEqual(dateAlone("2025-03-01", "month"));
        expect(await shown(signing)).toEqual(dateAlone("2025-02-01", "day"));
        expect(await shown(undated)).toBeNull();
        expect(audited).toContainEqual({
          occurredOn: { old: null, new: "2025-03-01" },
          occurredOnPrecision: { old: null, new: "month" },
        });

        // A date nobody can place leaves no item behind.
        const day = { date: "2025-01-01", precision: "day" } as const;
        const before = (await read()).length;
        for (const refused of [
          { listItemType: LIST_ITEM_TYPE.TASK, listId, occurredOn: day },
          { listItemType: LIST_ITEM_TYPE.EVENT, occurredOn: day },
          {
            listItemType: LIST_ITEM_TYPE.EVENT,
            listId,
            occurredOn: day,
            occurredAt: "2025-01-02T10:00:00Z",
          },
          {
            listItemType: LIST_ITEM_TYPE.EVENT,
            listId: createSafeId<"legalList">(),
            occurredOn: day,
          },
        ]) {
          // db-await-in-loop: each refusal is its own request.
          expect(
            unwrapStatus(await create({ name: "refused", ...refused })).code,
          ).toBe(400);
        }
        expect((await read()).length).toBe(before);
        expect(await db.$count(entities, eq(entities.name, "refused"))).toBe(0);

        expect(
          await setDate({ itemEntityId: meeting, occurredOn: day }),
        ).toEqual({ id: meeting });
        expect(await order()).toEqual([meeting, signing, undated, task]);
        await setDate({ itemEntityId: meeting, occurredOn: null });
        expect(await shown(meeting)).toBeNull();
        expect(await order()).toEqual([signing, undated, meeting, task]);

        // Clearing what was never set stores and records nothing.
        const recorded = audited.length;
        await setDate({ itemEntityId: undated, occurredOn: null });
        expect(audited.length).toBe(recorded);
        expect(
          await db.$count(
            legalListFactDetails,
            eq(legalListFactDetails.itemEntityId, undated),
          ),
        ).toBe(0);

        const refusals = [
          {
            answer: await setDate({
              itemEntityId: task,
              occurredOn: day,
              description: "not stored",
            }),
            code: 422,
          },
          {
            answer: await setDate(
              { itemEntityId: undated, occurredOn: day },
              other,
            ),
            code: 404,
          },
        ];
        expect(refusals.map(({ answer }) => unwrapStatus(answer).code)).toEqual(
          refusals.map(({ code }) => code),
        );
        expect(audited.length).toBe(recorded);
        const kept = (await read()).filter(({ id }) =>
          [task, undated].includes(id),
        );
        expect(
          kept.map(({ description, factDetails }) => ({
            description,
            factDetails,
          })),
        ).toEqual([
          { description: null, factDetails: null },
          { description: null, factDetails: null },
        ]);
        expect(matter.workspaceId).not.toBe(other.workspaceId);
      });
    }, 120_000); // timeout: creates and edits items against real PostgreSQL

    test("changing an item's type hides what the new type cannot carry and loses nothing", async () => {
      await withListFixture(
        testState,
        async (fixture) => {
          const { add, setDetails, changeType, read, shown } =
            await itemRequests(fixture);
          const item = await add("b payment", LIST_ITEM_TYPE.FACT, {
            date: "2025-05-05",
            precision: "day",
          });
          const later = await add("a delivery", LIST_ITEM_TYPE.EVENT, {
            date: "2025-06-01",
            precision: "day",
          });
          const details = {
            evidenceKind: "record",
            medium: "ledger",
            confidence: "low",
            interpretationNote: "The amount is disputed.",
            scoring: "held",
          } as const;
          expect(
            await setDetails({ itemEntityId: item, ...details }),
          ).toMatchObject(details);
          expect(
            unwrapStatus(
              await setDetails({ itemEntityId: later, confidence: "high" }),
            ).code,
          ).toBe(422);
          expect(await shown(later)).toEqual(dateAlone("2025-06-01", "day"));
          const asFact = await shown(item);
          expect(asFact).toMatchObject({
            ...details,
            occurredOn: "2025-05-05",
          });

          await changeType(item, LIST_ITEM_TYPE.EVENT);
          expect(await shown(item)).toEqual(dateAlone("2025-05-05", "day"));
          expect((await read()).map(({ id }) => id)).toEqual([item, later]);

          // An issue shows no such date, so it is not sorted by one either.
          await changeType(item, LIST_ITEM_TYPE.ISSUE);
          expect(await shown(item)).toBeNull();
          expect((await read()).map(({ id }) => id)).toEqual([later, item]);

          await changeType(item, LIST_ITEM_TYPE.FACT);
          expect(await shown(item)).toEqual(asFact);

          await changeType(later, LIST_ITEM_TYPE.TASK);
          expect(await shown(later)).toBeNull();
        },
        [LEGAL_LISTS_FEATURE_ID, LIST_VERIFICATION_FEATURE_ID],
      );
    }, 120_000); // timeout: changes types and rereads the list on real PostgreSQL
  },
);
