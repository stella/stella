import type { SafeDb } from "@/api/db/safe-db-types";
import {
  type ActionPlaceDeps,
  readCloudSide,
} from "@/api/lib/ai-execution/action-place";
import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import type { SafeId } from "@/api/lib/branded-types";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";

/** What the place decision reads in the running service. */
export const actionPlaceDeps = (safeDb: SafeDb): ActionPlaceDeps => ({
  control: getDesktopRunnerControl().control,
  // An unreadable policy keeps the action off computers.
  readPolicy: async (organizationId: SafeId<"organization">) =>
    (await readDesktopAIActionPolicy(safeDb, organizationId)).unwrapOr(
      "unreadable",
    ),
  readCloud: readCloudSide,
});
