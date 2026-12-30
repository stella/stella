import { panic, Result } from "better-result";
/**
 * The same proposal as `POST /positions`, reported as it is written.
 *
 * A reference checklist is tens of terms and takes minutes to produce. Asking
 * for it in one response means the reviewer waits with nothing on screen and
 * then meets the whole list at once. This endpoint sends each side, each
 * verified position, and each skipped term the moment the model closes it, so
 * the confirm step fills in while the model is still working.
 *
 * Same body, same prompt, same normalizer: a position that arrives here is
 * byte-identical to the one the batch endpoint would have returned for the
 * same model output.
 */

import { DOCUMENT_REVIEW_LIMITS } from "@stll/api-contract";

import { prepareReferenceProposal } from "@/api/handlers/document-reviews/prepare-proposal";
import {
  openReferenceProposalStream,
  proposalHandlerError,
} from "@/api/handlers/document-reviews/reference-positions";
import { proposeReviewPositionsBodySchema } from "@/api/handlers/document-reviews/schemas";
import { SSE_MEDIA_TYPE } from "@/api/http/cache";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { pinProposedPositions } from "@/api/lib/document-review/reference-passages";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import { memberSessionStreamBinding, sseResponse } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Processes document inputs and streams proposed review positions.",
  },
  description:
    "Stream proposed review positions from one or more reference documents as they are produced: the target's parties first, then each verified position (its kind, severity, what the term is for and what to compare, and the reference passages that state the standard), then what was read and deliberately not compared.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  responseMediaType: SSE_MEDIA_TYPE,
  mcp: { type: "internal", reason: "realtime_stream" },
  body: proposeReviewPositionsBodySchema,
} satisfies WorkspaceHandlerConfig;

/**
 * Why a stream stopped short. Everything a caller can be refused for — a
 * matter they cannot open, a model the organization has not enabled, an
 * exhausted budget, documents too large for the model — is decided before the
 * response starts and answered with an ordinary status code; only a failure once bytes are flowing arrives as an
 * event.
 */
export const REVIEW_PROPOSAL_STREAM_ERROR = {
  /** The model call failed, was cut short, or ran past its ceiling. Whatever
   *  already streamed stays valid; the list is simply not complete. */
  FAILED: "proposal_failed",
} as const;

const PROPOSE_POSITIONS_ACTION_KIND = "document-reviews.propose-positions";
const PIN_FAILURE = failureSink({
  event: "document_review.proposal.pin_failed",
  expected: [],
});

export const createProposePositionsStream = ({
  prepareProposal = prepareReferenceProposal,
  openProposalStream = openReferenceProposalStream,
  startAdmission = startExecutionAdmission,
}: {
  /** External document-preparation boundary; supplied by focused handler tests. */
  prepareProposal?: typeof prepareReferenceProposal | undefined;
  /** External model-dispatch boundary; supplied by focused handler tests. */
  openProposalStream?: typeof openReferenceProposalStream | undefined;
  /** External admission boundary; supplied by focused handler tests. */
  startAdmission?: typeof startExecutionAdmission | undefined;
} = {}) =>
  createSafeHandler(
    config,
    async function* ({
      body,
      request,
      safeDb,
      scopedDb,
      session,
      user,
      workspaceId,
      getOrgAISettings,
    }) {
      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = await getOrgAISettings();
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      const organizationId = session.activeOrganizationId;
      const prepared = yield* yield* prepareProposal({
        body,
        orgAIConfig,
        orgAIConfigStatus,
        organizationId,
        safeDb,
        signal: request.signal,
        userId: user.id,
        workspaceId,
      });

      // The proposal streams after the handler returns, so its admission is
      // held by the stream and released when the stream ends.
      const admission = yield* Result.await(
        startAdmission({
          organizationId,
          userId: user.id,
          organizationStateDb: scopedDb,
          mode: "concurrency-only",
          actionKind: PROPOSE_POSITIONS_ACTION_KIND,
        }),
      );

      const serviceTier = "standard" as const;
      const opened = openProposalStream({
        admission: admission.modelAdmission,
        target: prepared.target,
        references: prepared.references,
        seededPositions: body.seededPositions,
        perspective: body.perspective,
        positionsMax: DOCUMENT_REVIEW_LIMITS.positionsMax,
        targetEntityVersionId: prepared.targetEntityVersionId,
        organizationId,
        workspaceId,
        orgAIConfig,
        managedAIResidency,
        promptCachingEnabled,
        serviceTier,
        usageMetering: {
          actionType: "chat",
          organizationId,
          safeDb,
          serviceTier,
          userId: user.id,
          workspaceId,
        },
        // The client hanging up cancels the model call: nobody is left to read
        // the rest of the checklist, and the tokens are still being paid for.
        abortSignal: AbortSignal.any([request.signal, admission.signal]),
      });
      if (Result.isError(opened)) {
        await admission.release();
        return Result.err(proposalHandlerError(opened.error.cause));
      }

      const reserved = await admission.reservePeriod(
        {
          actionKind: PROPOSE_POSITIONS_ACTION_KIND,
          logicalPhaseId: Bun.randomUUIDv7(),
        },
        scopedDb,
      );
      if (Result.isError(reserved)) {
        await admission.release();
        return Result.err(reserved.error);
      }

      const events = opened.value;

      const sse = new ReadableStream<Uint8Array>({
        async start(controller) {
          const encoder = new TextEncoder();
          const writeEvent = (event: string, data: unknown): void => {
            if (request.signal.aborted) {
              return;
            }
            controller.enqueue(
              encoder.encode(
                `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
              ),
            );
          };
          try {
            for await (const event of events) {
              if (request.signal.aborted) {
                break;
              }
              switch (event.type) {
                case "parties":
                  writeEvent("parties", { parties: event.parties });
                  break;
                case "position": {
                  // The words leave through their own rows, never through the
                  // wire: the position is pinned before its frame is written
                  // and the frame carries ids. One write per position, in
                  // stream order, because each is answered as it is decided.
                  // db-await-in-loop: SAFETY: one write per streamed position, bounded by the proposal cap; the frame must carry row ids, so it cannot be written before its pin lands
                  const pinned = await safeDb(
                    async (tx) =>
                      await pinProposedPositions(tx, {
                        organizationId,
                        positions: [event.position],
                      }),
                  );
                  if (Result.isError(pinned)) {
                    observeFailure(pinned.error, { sink: PIN_FAILURE });
                    throw pinned.error;
                  }
                  writeEvent("position", {
                    index: event.index,
                    position: pinned.value[0],
                  });
                  break;
                }
                case "skipped":
                  writeEvent("skipped", {
                    index: event.index,
                    skipped: event.skipped,
                  });
                  break;
                case "done":
                  writeEvent("done", {
                    positionCount: event.positionCount,
                    skippedCount: event.skippedCount,
                  });
                  break;
                default:
                  event satisfies never;
                  panic(`Unhandled event: ${String(event)}`);
              }
            }
          } catch {
            // Every failure is reported before it reaches here, by the proposal
            // stream or by the pin above; the wire carries a code, never a
            // provider message.
            writeEvent("error", { code: REVIEW_PROPOSAL_STREAM_ERROR.FAILED });
          } finally {
            await admission.release();
            if (!request.signal.aborted) {
              controller.close();
            }
          }
        },
      });

      return Result.ok(
        sseResponse(sse, memberSessionStreamBinding({ session, user })),
      );
    },
  );

export default createProposePositionsStream();
