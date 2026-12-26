import { Result } from "better-result";

import { SIGNAL_KIND } from "@stll/api-contract/signals";

import { signalParamsSchema } from "@/api/handlers/signals/schema";
import { readLawDraftWait } from "@/api/lib/agent-skills/law-suggestion-status";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { loadVisibleSignal, serializeSignal } from "@/api/lib/signals/read";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one inbox signal with its evidence and suggestions; 404 when it is " +
    "not visible to the caller. waitsForComputerUntil is set while the " +
    "suggestion for a law change waits for a member's own computer.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  access: "read",
  params: signalParamsSchema,
} satisfies HandlerConfig;

const getSignal = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, memberRole, params }) {
    const row = yield* yield* loadVisibleSignal({
      safeDb,
      organizationId: session.activeOrganizationId,
      memberRole,
      signalId: params.signalId,
    });
    const waitsUntil =
      row.kind === SIGNAL_KIND.LAW_CHANGE
        ? yield* Result.await(
            readLawDraftWait({
              now: new Date(),
              organizationId: session.activeOrganizationId,
              of: { signalId: row.id },
            }),
          )
        : null;
    return Result.ok({
      ...serializeSignal(row),
      waitsForComputerUntil: waitsUntil?.toISOString() ?? null,
    });
  },
);

export default getSignal;
