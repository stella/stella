import { Result } from "better-result";

import type { MatterDeadlineList } from "@stll/api-contract/matter-deadlines";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { MATTER_DEADLINES_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { listMatterDeadlines } from "@/api/lib/workspaces/deadlines/operations";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the matter's statutory deadlines, soonest first: each with its " +
    "status (proposed, confirmed or dismissed), the computation, the " +
    "provision it applies and where it came from (a quoted document " +
    "passage or a lawyer's instruction). A confirmed deadline names the " +
    "deadline task it was filed as.",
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
} satisfies WorkspaceHandlerConfig;

const readMatterDeadlines = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId }) {
    const deadlines = yield* Result.await(
      listMatterDeadlines({ safeDb, workspaceId }),
    );
    return Result.ok({ deadlines } satisfies MatterDeadlineList);
  },
);

export default readMatterDeadlines;
