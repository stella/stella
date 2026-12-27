import { spyOn } from "bun:test";

import { newNotificationRealtimeEvent } from "@stll/api-contract";

import deleteComment from "@/api/handlers/tasks/comments/delete";
import type { SafeId } from "@/api/lib/branded-types";
import * as sse from "@/api/lib/sse";
import {
  expectRefusals,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  asking,
  expectHeld,
  taskComments,
} from "@/api/tests/helpers/task-comment-workflow";

testRlsWriteWorkflow(
  deleteComment,
  "an author deletes their own comment and nothing else, a colleague cannot, and a legal hold keeps the words",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const { at, comment, events, hold, recorded, seenBy } =
      await taskComments(actors);
    const kept = asking("Bob", people.lawyer.userId);
    const theirs = await comment("owner", kept);
    const first = asking("Alice", people.owner.userId);
    const own = await comment("lawyer", first);
    const input = (
      by: "owner" | "lawyer" | "stranger",
      commentId: SafeId<"comment">,
    ) => {
      const place = at(by);
      return request(deleteComment, {
        ...place,
        method: "DELETE",
        route: "/v1/tasks/:workspaceId/:taskId/comments/:commentId",
        params: { ...place.params, commentId },
      });
    };
    using told = spyOn(sse, "broadcastToUser");
    const read = async () => ({
      comments: await seenBy("lawyer"),
      events: await events(),
      told: [...told.mock.calls],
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
    await expectRefusals(deleteComment, read, [
      { input: input("stranger", own), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { comments: [beside, mine], events: written, told: [] },
      refused: input("lawyer", theirs),
      refusal: notFound,
      retry: input("lawyer", own),
      success: { id: own },
      after: {
        comments: [beside],
        events: [...written, recorded("lawyer")],
        // Whom it named: their notification went with the comment.
        told: [
          [
            people.owner.userId,
            actors.ids.orgA,
            newNotificationRealtimeEvent(),
          ],
        ],
      },
    });
    await hold();
    await expectHeld(deleteComment, read, input("owner", theirs));
  },
);
