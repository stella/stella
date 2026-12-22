import { panic, Result } from "better-result";
import * as v from "valibot";

import { eraseMemory } from "@/api/handlers/memories/erase";
import { MEMORY_RESOURCE_SET_UPDATES } from "@/api/handlers/memories/realtime";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const config = {
  effect: "write",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  permissions: { chat: ["update"] },
  mcp: { type: "internal", reason: "assistant_chat" },
  realtime: MEMORY_RESOURCE_SET_UPDATES,
  params: v.object({ memoryId: resourceIdSchema("aiMemory") }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["memory"],
  },
} satisfies HandlerConfig;

const deleteMemory = createSafeRootHandler(
  config,
  async function* ({
    getAccessibleWorkspaces,
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const accessibleWorkspaces = yield* Result.await(
      Result.tryPromise(async () => await getAccessibleWorkspaces()),
    );

    const outcome = yield* Result.await(
      safeDb(
        async (tx) =>
          await eraseMemory({
            accessibleWorkspaces,
            memberRole,
            memoryId: params.memoryId,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            tx,
            userId: user.id,
          }),
      ),
    );

    switch (outcome.type) {
      case "deleted":
        return Result.ok({ id: outcome.id });
      case "not_found":
        return Result.err(
          new HandlerError({ status: 404, message: "Memory not found" }),
        );
      case "forbidden":
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      case "held":
        return Result.err(legalHoldRefusal(outcome.error));
      default: {
        outcome satisfies never;
        return panic("Unhandled memory deletion outcome");
      }
    }
  },
);

export default deleteMemory;
