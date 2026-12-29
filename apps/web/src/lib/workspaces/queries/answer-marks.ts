import { queryOptions } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import {
  askAgainOnce,
  keepAnswerOnRefusal,
} from "@/lib/ai-execution/background-read";
import type { AskAgain } from "@/lib/ai-execution/background-read";
import { finishPaidRead } from "@/lib/ai-execution/paid-read";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { captureQueryError } from "@/lib/errors/query-result";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * The reads that bring an answer's marks to its page. Both refresh the
 * matter's answers from inside their own query function, so neither key may
 * sit under the answers' root: a refresh that covers its own reader waits for
 * itself, and cancels the read it has just started.
 */
export const answerMarksKeys = {
  requests: () => ["answer-marks-request"] as const,
  request: (workspaceId: string, justificationId: string | undefined) =>
    [...answerMarksKeys.requests(), workspaceId, justificationId] as const,
  refresh: (workspaceId: string, justificationId: string | undefined) =>
    ["answer-marks-refresh", workspaceId, justificationId] as const,
};

type AnswerMarksAsked = AskAgain & { type: "none" | "stored" | "failed" };

/**
 * Asks for the marks of one answer. A model works them out, so every place
 * that wants them shares this read, and it is sent once in a session: its
 * outcome is kept, a failure included, and never goes stale. Only a request
 * the server was too busy to take is sent once more. An answer that is worked
 * out again is a new answer with an id of its own.
 */
export const answerMarksOptions = (
  workspaceId: string,
  justificationId: string | undefined,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: answerMarksKeys.request(workspaceId, justificationId),
      queryFn: finishPaidRead(async ({ client }): Promise<AnswerMarksAsked> => {
        if (justificationId === undefined) {
          return panic("answer marks were requested without an answer");
        }
        // Refreshes the answers when it ends, also after a lost reply.
        const generateMarks = resourceMutation({
          mutation: "generateAnswerMarks",
          queryClient: client,
          mutationFn: async (answer: {
            workspaceId: string;
            justificationId: string;
          }) => {
            const workspaceApi = api.workspaces({
              workspaceId: toSafeId<"workspace">(answer.workspaceId),
            });
            return await invokeAppOnlyWrite(
              "workspaces.bounding-boxes.create",
              async () =>
                unwrapApiResponse(
                  await workspaceApi["bounding-boxes"].post({
                    justificationId: toSafeId<"justification">(
                      answer.justificationId,
                    ),
                  }),
                ),
            );
          },
        });
        const requested = await Result.tryPromise(async () => {
          const { boxes } = await generateMarks({
            workspaceId,
            justificationId,
          });
          return boxes.length === 0
            ? ({ type: "none" } as const)
            : ({ type: "stored" } as const);
        });
        if (Result.isError(requested)) {
          captureQueryError(requested.error, {
            fingerprintKey: "answerMarksOptions:failure",
            scope: { type: "handler", handlerId: "answerMarksOptions:failure" },
          });
          return keepAnswerOnRefusal({
            error: requested.error,
            held: client.getQueryState(
              answerMarksOptions(workspaceId, justificationId).queryKey,
            ),
            empty: { type: "failed" },
          });
        }
        return requested.value;
      }),
      retry: false,
      refetchInterval: askAgainOnce,
      staleTime: "static",
      gcTime: Infinity,
    }),
    { type: "independent" },
  );
