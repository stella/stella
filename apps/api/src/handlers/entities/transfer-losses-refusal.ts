import { and, eq, inArray, or } from "drizzle-orm";

import type { HandlerErrorDroppedColumns } from "@stll/api-contract/handler-refusal";

import { entityLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type DroppedValues = Extract<HandlerErrorDroppedColumns, { type: "values" }>;

/** A file cannot be agreed away: the move waits until it has a place. */
export const refuseDroppedFiles = (
  droppedColumns: Extract<HandlerErrorDroppedColumns, { type: "files" }>,
) => {
  const { count, files } = droppedColumns;
  const named = files
    .map(
      ({ columnName, documentName, fileName }) =>
        `"${fileName}" in column "${columnName}" of "${documentName}"`,
    )
    .join(", ");
  return new HandlerError({
    status: 409,
    // A client that does not know `droppedColumns` still offers the copy.
    code: "entity_transfer_unavailable",
    retryable: false,
    message: `The target matter has no file column for ${count} of the files, so nothing was moved: ${named}${count > files.length ? ", and more" : ""}.`,
    hint: "Copy instead, which keeps the original, or give both matters a file column of the same name and move again.",
    droppedColumns,
  });
};

type RefuseTransferLossesOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityIds: SafeId<"entity">[];
  /** The number of links the caller agreed to lose; none when undefined. */
  confirmedTaskLinks: number | undefined;
  /** The values without a place that nobody has agreed to lose yet. */
  droppedValues: DroppedValues | null;
};

/**
 * A link stays within one matter, so a move removes every link that has an end
 * among the moved items, also one between two of them. Asks once for
 * everything the move would remove and the caller has not confirmed.
 */
export const refuseTransferLosses = async ({
  tx,
  workspaceId,
  entityIds,
  confirmedTaskLinks = 0,
  droppedValues,
}: RefuseTransferLossesOptions): Promise<HandlerError | null> => {
  const count = await tx.$count(
    entityLinks,
    and(
      eq(entityLinks.workspaceId, workspaceId),
      or(
        inArray(entityLinks.sourceEntityId, entityIds),
        inArray(entityLinks.targetEntityId, entityIds),
      ),
    ),
  );
  const asksForLinks = count > confirmedTaskLinks;
  if (!asksForLinks && droppedValues === null) {
    return null;
  }
  const losses = [
    ...(asksForLinks
      ? [`task links, which cannot move to another matter: ${count}`]
      : []),
    ...(droppedValues === null
      ? []
      : [
          `the values of columns the target matter does not have: ${droppedValues.columns
            .map(
              ({ columnName, documents }) => `"${columnName}" (${documents})`,
            )
            .join(", ")}`,
        ]),
  ];
  const answers = [
    ...(asksForLinks ? [`confirmedTaskLinks: ${count}`] : []),
    ...(droppedValues === null
      ? []
      : [`confirmedDroppedColumns: "${droppedValues.confirmation}"`]),
  ];
  return new HandlerError({
    status: 409,
    code:
      droppedValues === null
        ? "entity_transfer_drops_task_links"
        : // A client that does not know `droppedColumns` still offers the copy.
          "entity_transfer_unavailable",
    retryable: false,
    message: `This move would remove ${losses.join("; and ")}. Nothing was moved.`,
    hint: `Ask the person whether these may be removed. If so, repeat the move with ${answers.join(" and ")}. A copy keeps the original with everything in it.`,
    ...(asksForLinks && { taskLinks: { count } }),
    ...(droppedValues !== null && { droppedColumns: droppedValues }),
  });
};
