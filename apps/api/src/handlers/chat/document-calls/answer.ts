import { Result } from "better-result";
import * as v from "valibot";

import { chatLocalRunDocumentCallAnswerRequestSchema } from "@stll/api-contract/chat-local-run-document-call";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Say what the editor returned for a change this page claimed from a run " +
    "on your computer. Taken however late it comes, also once the run has " +
    "ended; the first answer stands and the same page may send it again.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "realtime_stream" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    callId: v.pipe(v.string(), v.uuid()),
  }),
  body: chatLocalRunDocumentCallAnswerRequestSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Settles one call the caller's page claimed, by its claim id, in one conditional update of the desktop runner store.",
  },
  realtime: noResourceSetUpdates(
    "Settles a call no client lists; the page stored its suggestions with a write of their own.",
  ),
} satisfies HandlerConfig;

const answerDocumentCall = createSafeRootHandler(
  config,
  async function* ({ body, params, session, user }) {
    const { control, runBell } = getDesktopRunnerControl();
    const answered = yield* Result.await(
      control.answerDocumentCall({
        owner: {
          userId: user.id,
          organizationId: session.activeOrganizationId,
        },
        threadId: params.threadId,
        callId: params.callId,
        claimId: body.claimId,
        result: body.result,
        suggestionIds: body.suggestionIds,
      }),
    );
    if (answered.type === "not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Document call not found",
        }),
      );
    }
    runBell.ring(answered.runId);
    return Result.ok({ outcome: "answered" as const });
  },
);

export default answerDocumentCall;
