import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { workspaceMembers } from "@/api/db/schema";
import updateComment from "@/api/handlers/tasks/comments/update";
import type { SafeId } from "@/api/lib/branded-types";
import {
  expectRefusals,
  NOT_FOUND,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  asking,
  expectHeld,
  taskComments,
} from "@/api/tests/helpers/task-comment-workflow";

testRlsWriteWorkflow(
  updateComment,
  "an author rewrites their own comment and whom it names, a colleague cannot, and a legal hold keeps the words",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { ids, people, request, testDb } = actors;
    const { at, comment, events, hold, recorded, seenBy } =
      await taskComments(actors);
    const kept = asking("Bob", people.lawyer.userId);
    const theirs = await comment("owner", kept);
    const first = asking("Alice", people.owner.userId);
    const own = await comment("lawyer", first);
    const rewritten = { body: "Settled.", mentions: [] };
    const input = (
      by: "owner" | "lawyer" | "stranger",
      commentId: SafeId<"comment">,
      content: unknown = rewritten,
    ) => {
      const place = at(by);
      return request(updateComment, {
        ...place,
        method: "PATCH",
        route: "/v1/tasks/:workspaceId/:taskId/comments/:commentId",
        params: { ...place.params, commentId },
        body: v.parse(updateComment.config.body, content),
      });
    };
    const read = async () => ({
      comments: await seenBy("lawyer"),
      events: await events(),
    });
    const beside = {
      ...kept,
      authorId: people.owner.userId,
      id: theirs,
      mine: false,
    };
    const mine = {
      ...first,
      authorId: people.lawyer.userId,
      id: own,
      mine: true,
    };
    const written = [recorded("owner"), recorded("lawyer")];
    const notFound = {
      code: 404,
      response: { code: "comment_not_found", message: "Comment not found" },
    };
    await expectRefusals(updateComment, read, [
      { input: input("stranger", own), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { comments: [beside, mine], events: written },
      refused: input("lawyer", theirs),
      refusal: notFound,
      retry: input("lawyer", own),
      success: { id: own },
      after: {
        comments: [beside, { ...mine, ...rewritten }],
        events: [...written, recorded("lawyer")],
      },
    });
    // Naming someone who has since lost the matter does not lock the comment.
    const left = eq(workspaceMembers.userId, people.lawyer.userId);
    await testDb.delete(workspaceMembers).where(left);
    const reworded = { ...kept, body: `${kept.body} Today.` };
    await shownBy(
      updateComment,
      v.object({ id: v.string() }),
      input("owner", theirs, reworded),
    );
    deepStrictEqual(
      (await seenBy("owner")).find(({ id }) => id === theirs),
      { ...beside, ...reworded, mine: true },
    );
    await testDb
      .insert(workspaceMembers)
      .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId });
    await hold();
    await expectHeld(updateComment, read, input("owner", theirs));
  },
);
