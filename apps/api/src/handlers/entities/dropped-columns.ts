import { panic } from "better-result";

import type {
  DroppedFiles,
  HandlerErrorDroppedColumns,
  TransferLeftOut,
} from "@stll/api-contract/handler-refusal";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { FieldContent } from "@/api/db/schema-validators";
import type { EntitySnapshot } from "@/api/handlers/entities/copy-utils";
import type { SafeId } from "@/api/lib/branded-types";
import { isEmptyContent } from "@/api/lib/fields/write-field";

/** How many files a refusal names; it states the number of all of them. */
const NAMED_FILES = 5;

/** Whether a cell holds something a person would miss. */
export const carriesValue = (content: FieldContent): boolean => {
  switch (content.type) {
    case "error":
    case "pending":
    case "unsupported":
      return false;
    case "file":
    case "record":
      return true;
    case "text":
    case "single-select":
    case "multi-select":
    case "date":
    case "int":
    case "money":
    case "person":
    case "clip":
      return !isEmptyContent(content);
    default:
      content satisfies never;
      return panic("Unhandled field content type");
  }
};

type ReadDroppedColumnsOptions = {
  sourceEntities: readonly EntitySnapshot[];
  columnNames: ReadonlyMap<SafeId<"property">, string>;
  propertyIdMap: ReadonlyMap<SafeId<"property">, SafeId<"property">>;
  targetWorkspaceId: SafeId<"workspace">;
};

export type DroppedColumns = {
  leftOut: TransferLeftOut;
  /** What a move answers with; null when every value has a place. */
  refusal: HandlerErrorDroppedColumns | null;
};

export const NOTHING_DROPPED: DroppedColumns = {
  leftOut: { droppedColumns: [], droppedFiles: { count: 0, files: [] } },
  refusal: null,
};

/**
 * The columns whose values have no place in the other matter, over every
 * version the transfer carries: an earlier version's value would go as well.
 */
export const readDroppedColumns = ({
  sourceEntities,
  columnNames,
  propertyIdMap,
  targetWorkspaceId,
}: ReadDroppedColumnsOptions): DroppedColumns => {
  const nameOf = (propertyId: SafeId<"property">) =>
    columnNames.get(propertyId) ??
    panic("A value's column is not in its matter");
  const holders = new Map<SafeId<"property">, Set<SafeId<"entity">>>();
  const files = new Map<string, DroppedFiles["files"][number]>();
  for (const { id: entityId, name, versions } of sourceEntities) {
    for (const { propertyId, content } of versions.flatMap(
      ({ fields }) => fields,
    )) {
      if (propertyIdMap.has(propertyId) || !carriesValue(content)) {
        continue;
      }
      if (content.type === "file") {
        files.set(content.id, {
          columnName: nameOf(propertyId),
          documentName: name,
          fileName: content.fileName,
        });
        continue;
      }
      const held = holders.get(propertyId) ?? new Set();
      holders.set(propertyId, held.add(entityId));
    }
  }
  const droppedFiles = {
    count: files.size,
    files: [...files.values()].slice(0, NAMED_FILES),
  };
  const droppedColumns = [...holders]
    .map(([propertyId, held]) => ({
      columnName: nameOf(propertyId),
      documents: held.size,
    }))
    .toSorted((left, right) => right.documents - left.documents);
  const leftOut = { droppedColumns, droppedFiles };
  if (files.size > 0) {
    return { leftOut, refusal: { type: "files", ...droppedFiles } };
  }
  if (droppedColumns.length === 0) {
    return { leftOut, refusal: null };
  }
  // The yes is bound to this matter, these columns and these documents. It is
  // neither a secret nor a permission.
  const list = [...holders]
    .map(([propertyId, held]) =>
      JSON.stringify([propertyId, nameOf(propertyId), [...held].toSorted()]),
    )
    .toSorted();
  return {
    leftOut,
    refusal: {
      type: "values",
      confirmation: hashSha256Hex([targetWorkspaceId, ...list].join("\n")),
      columns: droppedColumns,
    },
  };
};
