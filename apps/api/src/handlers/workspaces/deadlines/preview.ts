import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { MATTER_DEADLINES_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { computeMatterDeadlineOrRefuse } from "@/api/lib/workspaces/deadlines/operations";
import { previewMatterDeadlineBodySchema } from "@/api/lib/workspaces/deadlines/schemas";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Count a statutory period from a trigger date under Czech or Slovak " +
    "rules without recording anything: the trigger day is excluded and an " +
    "end on a weekend or public holiday moves to the next working day. " +
    "Returns the nominal end, the computed date, each non-working day it " +
    "moved past and the counting rule's statutory basis. Record it on the " +
    "matter with matters.deadlines.create.",
  featureAccess: { featureId: MATTER_DEADLINES_FEATURE_ID, type: "required" },
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  body: previewMatterDeadlineBodySchema,
  aggregateMutation: {
    type: "independent",
    reason: "It counts a period and returns the date; nothing is written.",
  },
} satisfies WorkspaceHandlerConfig;

const previewMatterDeadline = createSafeHandler(
  config,
  async function* ({ body }) {
    const computation = yield* Result.await(
      Promise.resolve(computeMatterDeadlineOrRefuse(body)),
    );
    return Result.ok({ computation });
  },
);

export default previewMatterDeadline;
