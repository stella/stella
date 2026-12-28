import { inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { TASK_STATUS } from "@stll/api-contract/entity-options";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";

import { entities, legalHolds, workspaceMembers } from "@/api/db/schema";
import createComment from "@/api/handlers/tasks/comments/create";
import listComments from "@/api/handlers/tasks/comments/list";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { shownBy } from "@/api/tests/helpers/rls-actors";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Person = keyof Actors["people"];

const commentsShown = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      authorId: v.nullable(v.string()),
      body: v.string(),
      mentions: v.array(
        v.object({ end: v.number(), start: v.number(), userId: v.string() }),
      ),
      mine: v.boolean(),
    }),
  ),
});

/** A legal hold refuses the write and leaves what `read` returns alone. */
export const expectHeld = async <Input>(
  subject: { handler: (input: Input) => unknown },
  read: () => Promise<unknown>,
  input: Input,
) => {
  const before = await read();
  const { code, value } = unwrapStatus(await subject.handler(input));
  const refusal = v.parse(v.object({ code: v.string() }), value);
  deepStrictEqual(
    { status: code, code: refusal.code },
    { status: 409, code: LEGAL_HOLD_ACTIVE },
  );
  deepStrictEqual(await read(), before, "a held comment changed");
};

/** `Ask @Name.` with the name as a mention of `userId`. */
export const asking = (name: string, userId: string) => ({
  body: `Ask @${name}.`,
  mentions: [{ userId, start: 4, end: 5 + name.length }],
});

/**
 * One task of the first matter, which its owner and the lawyer can open and
 * the intern cannot, with the ways its comments are written and read.
 */
export const taskComments = async (actors: Actors) => {
  const { eventsAbout, ids, people, request, testDb } = actors;
  await testDb
    .delete(workspaceMembers)
    .where(
      inArray(workspaceMembers.userId, [
        people.lawyer.userId,
        people.intern.userId,
      ]),
    );
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId });
  const taskId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: taskId,
    workspaceId: ids.wsA1,
    kind: "task",
    status: TASK_STATUS.OPEN,
    name: "Check agreement",
  });
  const at = (by: Person) => {
    const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
    return { by, matter, params: { workspaceId: matter, taskId } } as const;
  };
  const writing = (by: Person, content: unknown) =>
    request(createComment, {
      ...at(by),
      method: "POST",
      route: "/v1/tasks/:workspaceId/:taskId/comments",
      body: v.parse(createComment.config.body, content),
    });
  const comment = async (by: Person, content: unknown) => {
    const { id } = await shownBy(
      createComment,
      v.object({ id: v.string() }),
      writing(by, content),
    );
    return toSafeId<"comment">(id);
  };
  const seenBy = async (by: Person) => {
    const { items } = await shownBy(
      listComments,
      commentsShown,
      request(listComments, {
        ...at(by),
        method: "GET",
        route: "/v1/tasks/:workspaceId/:taskId/comments",
        query: {},
      }),
    );
    return items;
  };
  return {
    at,
    comment,
    events: async () =>
      [...(await eventsAbout(AUDIT_RESOURCE_TYPE.ENTITY))].filter(
        ({ resourceId }) => resourceId === taskId,
      ),
    hold: async () => {
      await testDb.insert(legalHolds).values({
        id: createSafeId<"legalHold">(),
        organizationId: ids.orgA,
        scopeType: "entity",
        entityId: taskId,
        reason: "Court ordered preservation",
        placedBy: people.owner.userId,
      });
    },
    recorded: (by: Person) => ({
      userId: people[by].userId,
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: taskId,
    }),
    seenBy,
    writing,
  };
};
