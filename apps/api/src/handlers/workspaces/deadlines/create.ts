import { Result } from "better-result";

import { workspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { MATTER_DEADLINES_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { proposeMatterDeadline } from "@/api/lib/workspaces/deadlines/operations";
import { proposeMatterDeadlineBodySchema } from "@/api/lib/workspaces/deadlines/schemas";

const config = {
  effect: "write",
  idempotency: { type: "replay" },
  contract: "patch",
  description:
    "Propose a statutory deadline on the matter: the period is counted from " +
    "the trigger date under Czech or Slovak rules and recorded with where it " +
    "came from, either a passage quoted word for word from a document of " +
    "this matter (checked against its current text and pinned to that " +
    "version) or a lawyer's instruction. Optionally cite the provision that " +
    "sets the period, with the version applied. The deadline stays a " +
    "proposal until a member confirms it in stella.",
  featureAccess: { featureId: MATTER_DEADLINES_FEATURE_ID, type: "required" },
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  realtime: workspaceRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  body: proposeMatterDeadlineBodySchema,
  aggregateMutation: { type: "aggregate", aggregates: ["workspace"] },
} satisfies WorkspaceHandlerConfig;

export const createMatterDeadlineHandler = (legislationDb: LegislationReadDb) =>
  createSafeHandler(
    config,
    async function* ({
      body,
      recordAuditEvent,
      safeDb,
      session,
      user,
      workspaceId,
    }) {
      const deadline = yield* Result.await(
        proposeMatterDeadline({
          safeDb,
          workspaceId,
          organizationId: session.activeOrganizationId,
          userId: user.id,
          recordAuditEvent,
          legislationDb,
          input: body,
        }),
      );
      return Result.ok(deadline);
    },
  );

const createMatterDeadline = createMatterDeadlineHandler(
  legislationPublicReadDb,
);

export default createMatterDeadline;
