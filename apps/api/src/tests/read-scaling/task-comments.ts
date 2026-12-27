import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { commentMentions, comments, entities } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import listTaskComments from "@/api/handlers/tasks/comments/list";
import readTaskMuteState from "@/api/handlers/tasks/mute-state/get";
import listTaskPeople from "@/api/handlers/tasks/people/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

type TaskCommentReader = {
  database: TestDatabase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type SeedOptions = TaskCommentReader & { size: number };

const COMMENT = "@Eva please check the meeting date against the minutes.";

/** A task with `size` comments, each naming its reader. */
export const seedTaskCommentScaling = async ({
  size,
  ...reader
}: SeedOptions) => {
  const { database, userId, workspaceId } = reader;
  const taskId = createSafeId<"entity">();
  await database.insert(entities).values({
    id: taskId,
    workspaceId,
    kind: "task",
    name: "Check the minutes",
  });
  const commentIds = Array.from({ length: size }, () =>
    createSafeId<"comment">(),
  );
  await database.insert(comments).values(
    commentIds.map((id) => ({
      id,
      workspaceId,
      entityId: taskId,
      authorId: userId,
      body: COMMENT,
    })),
  );
  await database.insert(commentMentions).values(
    commentIds.map((commentId) => ({
      id: createSafeId<"commentMention">(),
      workspaceId,
      commentId,
      userId,
      start: 0,
      end: 4,
    })),
  );
  return {
    ...reader,
    taskId,
    cleanup: async () => {
      await database.delete(entities).where(eq(entities.id, taskId));
    },
  };
};

type TaskCommentFixture = Awaited<ReturnType<typeof seedTaskCommentScaling>>;

const readerContext = ({
  database,
  organizationId,
  userId,
  workspaceId,
}: TaskCommentReader) => ({
  safeDb: createSafeDb(
    withQueryLogger(database, queryCountLogger),
    [workspaceId],
    organizationId,
    userId,
  ),
  scopedDb: NO_DB,
  audit: NO_AUDIT,
  session: { activeOrganizationId: organizationId },
  user: { id: userId },
  workspaceId,
});

export const taskCommentsScalingScenario = {
  name: "task comments",
  definition: listTaskComments,
  measure: async (fixture: TaskCommentFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listTaskComments.handler(
        createTestHandlerContext<
          Parameters<typeof listTaskComments.handler>[0]
        >({
          ...readerContext(fixture),
          params: {
            workspaceId: fixture.workspaceId,
            taskId: fixture.taskId,
          },
          query: {},
        }),
      );
      if (!("items" in response)) {
        return panic("Task comment scaling requires a comment page");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.items.length,
      };
    }),
};

export const taskMuteStateScalingScenario = {
  name: "whether a task is muted",
  definition: readTaskMuteState,
  measure: async (fixture: TaskCommentFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await readTaskMuteState.handler(
        createTestHandlerContext<
          Parameters<typeof readTaskMuteState.handler>[0]
        >({
          ...readerContext(fixture),
          params: {
            workspaceId: fixture.workspaceId,
            taskId: fixture.taskId,
          },
        }),
      );
      if (!("muteState" in response)) {
        return panic("Task mute scaling requires a state");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};

export const taskPeopleScalingScenario = {
  name: "people a task comment can name",
  definition: listTaskPeople,
  measure: async (reader: TaskCommentReader) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listTaskPeople.handler(
        createTestHandlerContext<Parameters<typeof listTaskPeople.handler>[0]>({
          ...readerContext(reader),
          params: { workspaceId: reader.workspaceId },
        }),
      );
      if (!("people" in response)) {
        return panic("Task people scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.people.length,
      };
    }),
};
