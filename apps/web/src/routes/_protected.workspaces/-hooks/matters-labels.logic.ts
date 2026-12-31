import type { PendingTextKey } from "@/components/pending-text";
import type { MattersColumnId } from "@/lib/workspaces/types";

/** The message each matters table column is named by, for both phases. */
export const MATTERS_COLUMN_LABEL_KEYS = {
  client: "workspaces.parties.client",
  team: "internalLibrary.contributors.people",
  reference: "common.reference",
  entityCount: "workspaces.overview.totalItems",
  lastActivityAt: "workspaces.lastActive",
  createdAt: "common.createdAt",
} as const satisfies Record<MattersColumnId, PendingTextKey>;
