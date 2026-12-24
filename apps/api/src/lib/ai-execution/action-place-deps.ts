import type { SafeDb } from "@/api/db/safe-db-types";
import {
  type ActionPlaceDeps,
  readCloudSide,
} from "@/api/lib/ai-execution/action-place";
import { readComputerAccess } from "@/api/lib/ai-execution/desktop-ai-actions";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";

/** What the place decision reads in the running service. */
export const actionPlaceDeps = (safeDb: SafeDb): ActionPlaceDeps => ({
  control: getDesktopRunnerControl().control,
  // What cannot be read keeps the action off computers.
  readAccess: async (owner) =>
    (await readComputerAccess(safeDb, owner)).unwrapOr("unreadable"),
  readCloud: readCloudSide,
});
