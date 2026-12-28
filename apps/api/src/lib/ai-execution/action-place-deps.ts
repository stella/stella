import type { SafeDb } from "@/api/db/safe-db-types";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import {
  type ActionPlaceDeps,
  readCloudSide,
} from "@/api/lib/ai-execution/action-place";
import { readComputerAccess } from "@/api/lib/ai-execution/desktop-ai-actions";
import { requireMemberAIAccess } from "@/api/lib/ai-execution/member-ai-access";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";

/** What the place decision reads in the running service. */
export const actionPlaceDeps = (safeDb: SafeDb): ActionPlaceDeps => ({
  control: getDesktopRunnerControl().control,
  // What cannot be read keeps the action off computers.
  readAccess: async (owner) =>
    (await readComputerAccess(safeDb, owner)).unwrapOr("unreadable"),
  readCloud: readCloudSide,
  readSeat: async (owner) =>
    await requireMemberAIAccess({
      ...owner,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
      safeDb,
    }),
});
