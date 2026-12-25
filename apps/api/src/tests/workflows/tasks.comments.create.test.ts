import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import createComment from "@/api/handlers/tasks/comments/create";
import listPeople from "@/api/handlers/tasks/people/list";
import {
  expectRefusals,
  NOT_FOUND,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  asking,
  taskComments,
} from "@/api/tests/helpers/task-comment-workflow";

testRlsWriteWorkflow(
  createComment,
  "a comment names a colleague who can open the task, once even when it is sent twice, and never one who cannot",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { ids, people, request } = actors;
    const { events, recorded, seenBy, writing } = await taskComments(actors);
    const read = async () => ({
      owner: await seenBy("owner"),
      lawyer: await seenBy("lawyer"),
      events: await events(),
    });
    const offered = await shownBy(
      listPeople,
      v.object({ people: v.array(v.object({ userId: v.string() })) }),
      request(listPeople, {
        by: "lawyer",
        matter: ids.wsA1,
        method: "GET",
        route: "/v1/tasks/:workspaceId/people",
        params: { workspaceId: ids.wsA1 },
      }),
    );
    deepStrictEqual(
      new Set(offered.people.map(({ userId }) => userId)),
      new Set([people.owner.userId, people.lawyer.userId]),
    );
    const colleague = asking("Alice", people.owner.userId);
    await expectRefusals(createComment, read, [
      {
        input: writing("stranger", { body: "Hello" }),
        refusal: NOT_FOUND,
      },
      {
        input: writing("lawyer", {
          ...colleague,
          mentions: [{ userId: people.owner.userId, start: 0, end: 4 }],
        }),
        refusal: {
          code: 400,
          response: {
            code: "comment_mention_invalid",
            message: "A mention must cover its own @name in the comment",
          },
        },
      },
    ]);
    await verify({
      read,
      before: { owner: [], lawyer: [], events: [] },
      refused: writing("lawyer", asking("Bob", people.intern.userId)),
      refusal: {
        code: 400,
        response: {
          code: "comment_mention_no_access",
          message: "A mentioned person cannot open this matter",
        },
      },
      retry: () => writing("lawyer", colleague),
      replay: "stored-response",
      seededIds: [],
      createdResponse: { idKey: "id", expected: (id) => ({ id }) },
      created: (id) => {
        const shown = { ...colleague, authorId: people.lawyer.userId, id };
        return {
          owner: [{ ...shown, mine: false }],
          lawyer: [{ ...shown, mine: true }],
          events: [recorded("lawyer")],
        };
      },
    });
  },
);
