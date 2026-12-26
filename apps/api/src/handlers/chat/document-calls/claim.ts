import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  type ChatLocalRunDocumentCallClaimOutcome,
  chatLocalRunDocumentCallClaimRequestSchema,
} from "@stll/api-contract/chat-local-run-document-call";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readRunDocumentAccess } from "@/api/lib/desktop-runner/run-document-access";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Take a change a run on your computer asked for in the document open " +
    "beside its chat, so that this page makes it. The first page to claim " +
    "an open call gets what the run asked for; the same claim again gets it " +
    "again, and any other page gets `not_claimed`. A page that shows another " +
    "document or version, or cannot edit it, declines, which leaves the call " +
    "open for another page.",
  permissions: { chat: ["create"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "realtime_stream" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    callId: v.pipe(v.string(), v.uuid()),
  }),
  body: chatLocalRunDocumentCallClaimRequestSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Moves one call of the caller's own run in the desktop runner store, which takes the run's row inside its own transaction.",
  },
  realtime: noResourceSetUpdates(
    "Gives one call of a run to the page that asks; no client lists the calls.",
  ),
} satisfies HandlerConfig;

const outcome = (value: ChatLocalRunDocumentCallClaimOutcome) =>
  Result.ok({ outcome: value });

const notFound = () =>
  Result.err(
    new HandlerError({
      status: 404,
      code: "not_found",
      message: "Document call not found",
    }),
  );

const claimDocumentCall = createSafeRootHandler(
  config,
  async function* ({
    body,
    getAccessibleWorkspaces,
    params,
    safeDb,
    session,
    user,
  }) {
    const { control } = getDesktopRunnerControl();
    const call = {
      owner: {
        userId: user.id,
        organizationId: session.activeOrganizationId,
      },
      threadId: params.threadId,
      callId: params.callId,
    };
    if (body.type === "decline") {
      const declined = yield* Result.await(
        control.declineDocumentCall({ ...call, reason: body.reason }),
      );
      return declined ? outcome({ type: "not_claimed" }) : notFound();
    }
    const { claimId, document } = body;
    // The matter may have closed or moved, and the member may have lost it,
    // since the run asked; what is claimed is checked as it stands now.
    const workspaces = yield* Result.await(
      Result.tryPromise(async () => await getAccessibleWorkspaces()),
    );
    const access = yield* Result.await(
      readRunDocumentAccess({
        document,
        matterStatus: (matterId) =>
          workspaces.find(({ id }) => id === matterId)?.status,
        safeDb,
      }),
    );
    switch (access) {
      case "changeable":
        break;
      case "unavailable":
        return notFound();
      case "other_version":
        yield* Result.await(
          control.declineDocumentCall({ ...call, reason: "other_version" }),
        );
        return outcome({ type: "not_claimed" });
      default:
        access satisfies never;
        return panic("Unhandled document access");
    }
    const claimed = yield* Result.await(
      control.claimDocumentCall({ ...call, claimId, document }),
    );
    switch (claimed.type) {
      case "claimed":
        return outcome({
          type: "claimed",
          toolName: claimed.toolName,
          input: claimed.args,
        });
      case "unavailable":
        return outcome({ type: "not_claimed" });
      case "not_found":
      case "other_document":
        return notFound();
      default:
        claimed satisfies never;
        return panic("Unhandled document call claim");
    }
  },
);

export default claimDocumentCall;
