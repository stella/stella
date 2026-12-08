import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_LOCAL_RUN_STEP_CONTENT_WINDOW } from "@stll/api-contract/chat-local-run-step-content";
import {
  CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH,
  chatLocalRunOfCall,
} from "@stll/api-contract/chat-local-run-step-output";
import { numberFromString } from "@stll/api-contract/http-input";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { chatThreads } from "@/api/db/schema";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { stepContentAnswer } from "@/api/lib/desktop-runner/step-content-answer";
import {
  isStepStillAwaited,
  readVisibleStepContent,
} from "@/api/lib/desktop-runner/step-contents";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

const byteCount = (maximum: number) =>
  numberFromString(
    v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(maximum)),
  );

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "What one step of a run on your computer produced (a command's output, " +
    "a change's diff, a subagent's conversation, an image it viewed), as " +
    "stella stores it with the conversation. Text is answered in windows: " +
    "read on from `nextStart`. A thread that is neither yours nor shared " +
    "with you is a 404.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    callId: v.pipe(
      v.string(),
      v.nonEmpty(),
      v.maxLength(CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH),
      // Harnesses mint the id's tail with no character set; each UTF-8 byte
      // percent-encodes to at most three in the path.
      v.maxBytes(CHAT_LOCAL_RUN_CALL_ID_MAX_LENGTH),
    ),
  }),
  query: v.object({
    start: v.optional(byteCount(CHAT_LOCAL_RUN_STEP_CONTENT_WINDOW.maxBytes)),
    limit: v.optional(byteCount(CHAT_LOCAL_RUN_STEP_CONTENT_WINDOW.maxBytes)),
  }),
} satisfies HandlerConfig;

type StepContentDependencies = {
  control: () => Pick<DesktopRunnerControl, "isStepRunOpen">;
};

/** One step's content for whoever may read its thread, and for no one else. */
export const createLocalRunStepContent = (
  dependencies?: StepContentDependencies,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      params: { threadId, callId },
      query: {
        start = 0,
        limit = CHAT_LOCAL_RUN_STEP_CONTENT_WINDOW.defaultBytes,
      },
      safeDb,
      session,
      user,
    }) {
      const runId = chatLocalRunOfCall(callId);
      if (runId === null) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Step not found",
          }),
        );
      }
      const reader = {
        userId: user.id,
        organizationId: session.activeOrganizationId,
      };
      // Read in the member's own scope: the database shows a step only with
      // its thread, so a thread this member cannot read (neither theirs nor
      // shared with them) answers nothing.
      const visible = yield* Result.await(
        readVisibleStepContent(safeDb, {
          owner: reader,
          threadId,
          stepKey: sha256Hex(callId),
        }),
      );
      if (visible === null) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Chat thread not found",
          }),
        );
      }
      if (visible.type === "awaited") {
        // Its run is over and said it still had to send the step: arriving
        // while such a step has time, not stored after.
        const stillAwaited = isStepStillAwaited(
          visible.since,
          new Date(Temporal.Now.instant().epochMilliseconds),
        );
        return Result.ok(
          stepContentAnswer(
            { type: stillAwaited ? "arriving" : "not_stored" },
            { start, limit },
          ),
        );
      }
      if (visible.type !== "none") {
        return Result.ok(stepContentAnswer(visible, { start, limit }));
      }
      const control =
        dependencies?.control() ?? getDesktopRunnerControl().control;
      // The run is on the thread owner's computer, whoever reads the step.
      const threadOwner = yield* Result.await(
        safeDb(async (tx) =>
          (
            await tx
              .select({ userId: chatThreads.userId })
              .from(chatThreads)
              .where(
                and(
                  eq(chatThreads.id, threadId),
                  readableChatThreadPredicate(reader),
                ),
              )
              .limit(1)
          ).at(0),
        ),
      );
      const open =
        threadOwner !== undefined &&
        (yield* Result.await(
          control.isStepRunOpen({
            owner: {
              userId: brandPersistedUserId(threadOwner.userId),
              organizationId: session.activeOrganizationId,
            },
            threadId,
            runId,
          }),
        ));
      const content = { type: open ? "arriving" : "not_stored" } as const;
      return Result.ok(stepContentAnswer(content, { start, limit }));
    },
  );

export default createLocalRunStepContent();
