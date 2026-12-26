import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import type { NotificationMuteState } from "@stll/api-contract/notifications";

import { notificationMutes } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import listComments from "@/api/handlers/tasks/comments/list";
import updateMuteState from "@/api/handlers/tasks/mute-state/update";
import type { SafeId } from "@/api/lib/branded-types";
import {
  expectNoChange,
  expectRefusals,
  NOT_FOUND,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { taskComments } from "@/api/tests/helpers/task-comment-workflow";

testRlsWriteWorkflow(
  updateMuteState,
  "a person silences a task for themselves alone, a colleague on the same matter cannot see it, and takes it back",
  async (verify, fixture) => {
    const { muted, unmuted } = NOTIFICATION_MUTE_STATE;
    const actors = await rlsActors(fixture);
    const { ids, people, request, testDb } = actors;
    const { at } = await taskComments(actors);
    const input = (
      by: "lawyer" | "owner" | "stranger",
      muteState: NotificationMuteState,
      taskId?: SafeId<"entity">,
    ) => {
      const place = at(by);
      return request(updateMuteState, {
        ...place,
        method: "PATCH",
        route: "/v1/tasks/:workspaceId/:taskId/mute-state",
        params: { ...place.params, taskId: taskId ?? place.params.taskId },
        body: { muteState },
      });
    };
    const shownTo = async (by: "lawyer" | "owner") => {
      const { muteState } = await shownBy(
        listComments,
        v.object({ muteState: v.string() }),
        request(listComments, {
          ...at(by),
          method: "GET",
          route: "/v1/tasks/:workspaceId/:taskId/comments",
          query: {},
        }),
      );
      return muteState;
    };
    // Without the handler's own filter, so only the row policies choose.
    const rowsOf = async (by: "lawyer" | "owner") => {
      const rows = await createScopedDb(
        testDb,
        [ids.wsA1],
        ids.orgA,
        people[by].userId,
      )(
        async (tx) =>
          await tx
            .select({ userId: notificationMutes.userId })
            .from(notificationMutes),
      );
      return rows.map(({ userId }) => userId);
    };
    const read = async () => ({
      lawyer: await shownTo("lawyer"),
      owner: await shownTo("owner"),
      lawyerRows: await rowsOf("lawyer"),
      ownerRows: await rowsOf("owner"),
    });
    const before = {
      lawyer: unmuted,
      owner: unmuted,
      lawyerRows: [],
      ownerRows: [],
    };
    await verify({
      read,
      before,
      // A document of the matter: only a task can be silenced.
      refused: input("lawyer", muted, ids.entityA1),
      refusal: {
        code: 404,
        response: { code: "task_not_found", message: "Task not found" },
      },
      retry: input("lawyer", muted),
      success: { muteState: muted },
      after: {
        ...before,
        lawyer: muted,
        lawyerRows: [people.lawyer.userId],
      },
    });
    await expectNoChange(updateMuteState, read, {
      input: input("lawyer", muted),
      value: { muteState: muted },
    });
    // A colleague who takes back a mute takes back only their own.
    await expectNoChange(updateMuteState, read, {
      input: input("owner", unmuted),
      value: { muteState: unmuted },
    });
    await expectRefusals(updateMuteState, read, [
      { input: input("stranger", unmuted), refusal: NOT_FOUND },
    ]);
    await shownBy(
      updateMuteState,
      v.object({ muteState: v.literal(unmuted) }),
      input("lawyer", unmuted),
    );
    deepStrictEqual(await read(), before);
  },
);
