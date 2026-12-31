import {
  checkpointDesktopEditSessionBodySchema,
  checkpointDesktopEditSessionHandler,
  checkpointDesktopEditSessionParamsSchema,
} from "@/api/handlers/entities/checkpoint-desktop-edit-session";
import { defineEndpoint } from "@/api/lib/endpoints";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { checkpointWriteContract } from "@/api/lib/write-contract/raw-write-contracts";
import { assertWriteContract } from "@/api/lib/write-contract/write-contract";

const checkpointSession = defineEndpoint.public(
  {
    effect: "write",
    ...checkpointWriteContract,
    body: checkpointDesktopEditSessionBodySchema,
    params: checkpointDesktopEditSessionParamsSchema,
    realtime: noResourceSetUpdates(
      "A checkpoint changes the session's draft, the suggestions that draft holds and the audit log; the handler announces the document itself when it stores one.",
    ),
  },
  async ({ body, params, request, server }) =>
    await checkpointDesktopEditSessionHandler({
      body,
      sessionId: params.sessionId,
      request,
      server,
    }),
);

assertWriteContract(checkpointSession.config);
export default checkpointSession;
