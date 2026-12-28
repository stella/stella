import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { taskAssignees, workspaceMembers } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readTaskCommentAudience } from "@/api/lib/entities/comments/audience";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import {
  asking,
  taskComments,
} from "@/api/tests/helpers/task-comment-workflow";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  await releaseRlsFixture();
});

/** A task only the owner and the lawyer can open, and who hears of a comment. */
const task = async () => {
  const actors = await rlsActors(fixture);
  const { ids, people, testDb } = actors;
  type Person = keyof typeof people;
  const { at, comment } = await taskComments(actors);
  const { taskId } = at("owner").params;
  return {
    comment,
    people,
    assign: async (...assigned: Person[]) => {
      await testDb.insert(taskAssignees).values(
        assigned.map((person) => ({
          id: createSafeId<"taskAssignee">(),
          workspaceId: ids.wsA1,
          entityId: taskId,
          userId: people[person].userId,
          role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
        })),
      );
    },
    leave: async (person: Person) => {
      await testDb
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.userId, people[person].userId));
    },
    /** Whom the comment is news to, read as its delivery reads it. */
    told: async (commentId: SafeId<"comment">) =>
      (
        await readTaskCommentAudience(testDb, {
          commentId,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
        })
      )?.userIds,
  };
};

describe("who hears of a task comment that does not name them", () => {
  test("nobody, when no one is on the task or has commented", async () => {
    const { comment, told } = await task();
    expect(await told(await comment("owner", { body: "First" }))).toEqual([]);
  });

  test("the people on the task who can open it, never its author", async () => {
    const { assign, comment, leave, people, told } = await task();
    await assign("owner", "lawyer", "intern");
    const written = await comment("owner", { body: "First" });
    expect(await told(written)).toEqual([people.lawyer.userId]);
    await leave("lawyer");
    expect(await told(written)).toEqual([]);
  });

  test("someone named in the comment hears of the mention only", async () => {
    const { assign, comment, people, told } = await task();
    await assign("lawyer");
    const written = await comment(
      "owner",
      asking("Lawyer", people.lawyer.userId),
    );
    expect(await told(written)).toEqual([]);
  });

  test("an earlier commenter, once however often they wrote", async () => {
    const { assign, comment, people, told } = await task();
    await assign("owner");
    const first = await comment("owner", { body: "First" });
    await comment("owner", { body: "Second" });
    const answer = await comment("lawyer", { body: "Answer" });
    expect(await told(answer)).toEqual([people.owner.userId]);
    expect(await told(first)).toEqual([]);
  });

  test("nobody once the comment was deleted", async () => {
    const { told } = await task();
    expect(await told(createSafeId<"comment">())).toBeUndefined();
  });
});
