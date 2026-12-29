import { Result } from "better-result";
import * as v from "valibot";

import { SIGNAL_STATUS } from "@stll/api-contract/signals";

import { resultTx } from "@/api/db/safe-db";
import { signalParamsSchema } from "@/api/handlers/signals/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { withVisibleSignal } from "@/api/lib/signals/proofs/signal-visible-to";
import {
  selectVisibleSignalInTransaction,
  serializeSignal,
} from "@/api/lib/signals/read";
import { authorizeSignalReplay } from "@/api/lib/signals/replay-authorization";
import {
  SIGNAL_EVENT_TYPE,
  transitionSignal,
} from "@/api/lib/signals/transition";

const config = {
  effect: "write",
  contract: "patch",
  // A repeated request, sent after a lost reply, gets the stored answer.
  idempotency: { type: "replay" },
  description:
    "Take back the answer to an inbox signal: it is open again for whoever " +
    "had it. Refused for one accepted as a task or a matter, which is " +
    "reopened there.",
  permissions: { signal: ["resolve"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  params: v.strictObject(signalParamsSchema.entries),
  realtime: noResourceSetUpdates(
    "transitionSignal already announces the changed signal set to the organization",
  ),
  aggregateMutation: {
    type: "independent",
    reason: "Moves one signal, held by its own row lock.",
  },
} satisfies HandlerConfig;

const reopenSignal = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    memberRole,
    params,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const reopened = yield* Result.await(
      resultTx(safeDb, async (transaction) =>
        withVisibleSignal<
          ReturnType<typeof serializeSignal>,
          HandlerError<404> | HandlerError<409>
        >(
          {
            tx: transaction,
            organizationId,
            actorUserId: user.id,
            memberRole,
            signalId: params.signalId,
          },
          async ({ tx, signal, actor, proof, existing }) => {
            const produced = existing.acceptedResult?.result.type ?? "none";
            if (produced !== "none") {
              return Result.err(
                new HandlerError({
                  status: 409,
                  code: "signal_became_work",
                  message:
                    "This item became a task or a matter; open that again instead",
                }),
              );
            }
            const transition = await transitionSignal({
              tx,
              visibility: proof,
              signalId: signal,
              actorUserId: actor,
              from: [SIGNAL_STATUS.ACCEPTED, SIGNAL_STATUS.DISMISSED],
              set: {
                status: SIGNAL_STATUS.NEW,
                acceptedResult: null,
                dismissReason: null,
                resolvedAt: null,
              },
              event: { type: SIGNAL_EVENT_TYPE.REOPENED },
              audit: {
                recordAuditEvent,
                workspaceId: existing.workspaceId,
                previousStatus: existing.status,
                metadata: { kind: existing.kind, scoutKey: existing.scoutKey },
              },
            });
            if (transition.isErr()) {
              return Result.err(transition.error);
            }
            const [row] = await selectVisibleSignalInTransaction({
              tx: tx.value,
              organizationId,
              memberRole,
              signalId: params.signalId,
            });
            if (!row) {
              return Result.err(
                new HandlerError({
                  status: 404,
                  code: "not_found",
                  message: "Signal not found",
                }),
              );
            }
            return Result.ok(serializeSignal(row));
          },
        ),
      ),
    );
    return Result.ok(reopened);
  },
  { authorize: authorizeSignalReplay },
);

export default reopenSignal;
