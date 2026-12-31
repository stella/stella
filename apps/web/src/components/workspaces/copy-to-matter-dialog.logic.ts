import type {
  DroppedFiles,
  HandlerErrorDroppedColumns,
  SafeErrorBody,
} from "@stll/api-contract/handler-refusal";

import type { TranslationKey } from "@/i18n/types";
import type { EntityKind } from "@/lib/types";

const copyToMatterErrorKeys = {
  changed: "workspaces.copyToMatter.sourceChanged",
  limit: "workspaces.copyToMatter.sourceVersionLimit",
  inUse: "workspaces.copyToMatter.sourceInUse",
  referenced: "workspaces.copyToMatter.sourceReferenced",
  unsavedCopy: "workspaces.copyToMatter.sourceUnsavedCopy",
  listItem: "workspaces.copyToMatter.sourceListItem",
  folderHoldsListItems: "workspaces.copyToMatter.sourceFolderHoldsListItems",
  unavailable: "workspaces.copyToMatter.sourceUnavailable",
  fallback: "errors.actionFailed",
} as const satisfies Record<string, TranslationKey>;

export const getCopyToMatterErrorKey = (value: unknown) => {
  if (typeof value !== "object" || value === null || !("code" in value)) {
    return copyToMatterErrorKeys.fallback;
  }

  switch (value.code) {
    case "entity_transfer_source_changed":
      return copyToMatterErrorKeys.changed;
    case "entity_transfer_source_limit":
      return copyToMatterErrorKeys.limit;
    case "entity_transfer_source_in_use":
      return copyToMatterErrorKeys.inUse;
    case "entity_transfer_source_referenced":
      return copyToMatterErrorKeys.referenced;
    case "entity_transfer_source_unsaved_copy":
      return copyToMatterErrorKeys.unsavedCopy;
    case "entity_transfer_list_item":
      return copyToMatterErrorKeys.listItem;
    case "entity_transfer_folder_holds_list_items":
      return copyToMatterErrorKeys.folderHoldsListItems;
    case "entity_transfer_unavailable":
      return copyToMatterErrorKeys.unavailable;
    default:
      return copyToMatterErrorKeys.fallback;
  }
};

/** An item that was not transferred, and what the person can do about it. */
export type CopyToMatterFailure = {
  entityId: string;
  entityName: string;
  reason: string;
};

export type CopyToMatterEntity = {
  entityId: string;
  entityName: string;
  kind: EntityKind;
  /** Ancestor entity IDs from the immediate parent up to the root. The
   *  transfer drops any entity whose ancestor is also selected, since copying
   *  the selected ancestor folder already carries the whole subtree. The chain
   *  must be resolved from a lookup spanning every entity (not just the
   *  selection) so it stays unbroken across unselected intermediate folders. */
  ancestorIds: string[];
};

export type MoveMode = "copy" | "move";

/** What a move removes for good, as the server's refusals named it. */
type TransferLosses = {
  taskLinks: number;
  droppedColumns: Extract<
    HandlerErrorDroppedColumns,
    { type: "values" }
  > | null;
};

/** An item with what the person agrees to lose with it. */
export type TransferItem = CopyToMatterEntity & { losses: TransferLosses };

/** An item that cannot move at all, with the files that have no place there. */
export type RefusedFiles = { item: TransferItem; files: DroppedFiles };

export const NO_LOSSES: TransferLosses = { taskLinks: 0, droppedColumns: null };

/**
 * The item with everything a refusal asks about, or null when it asks nothing.
 * A refusal names only what is not agreed yet, so earlier answers stay.
 */
export const itemWithLosses = (
  item: TransferItem,
  { taskLinks, droppedColumns }: SafeErrorBody,
): TransferItem | null => {
  const values = droppedColumns?.type === "values" ? droppedColumns : undefined;
  if (taskLinks === undefined && values === undefined) {
    return null;
  }
  return {
    ...item,
    losses: {
      taskLinks: taskLinks?.count ?? item.losses.taskLinks,
      droppedColumns: values ?? item.losses.droppedColumns,
    },
  };
};

// Walk the immediate-parent links up to the root. The lookup must span every
// entity so the chain is unbroken even when an intermediate folder is not part
// of the selection; the visited guard stops a cyclic parent link.
export const resolveAncestorIds = (
  entityId: string,
  parentById: ReadonlyMap<string, string | null>,
): string[] => {
  const ancestorIds: string[] = [];
  const visited = new Set<string>([entityId]);
  let parentId = parentById.get(entityId) ?? null;

  while (parentId && !visited.has(parentId)) {
    ancestorIds.push(parentId);
    visited.add(parentId);
    parentId = parentById.get(parentId) ?? null;
  }

  return ancestorIds;
};

export type AncestorLinkSource = {
  entityId: string;
  parentId: string | null;
  children?: readonly AncestorLinkSource[];
};

// Build a parent lookup from a selection alone: seed each target's own parent,
// then overlay every parent->child link inside the selected subtrees. This only
// spans entities present in the selection and the visible tree, so a chain that
// passes through a folder hidden by a filter/search is incomplete. Filesystem
// callers pass a resolver spanning the backfilled ancestor links instead, so
// the chain stays unbroken across hidden intermediate folders.
export const buildSelectionParentLookup = (
  targets: readonly AncestorLinkSource[],
): Map<string, string | null> => {
  const parentById = new Map<string, string | null>();
  for (const target of targets) {
    parentById.set(target.entityId, target.parentId);
  }
  const indexChildren = (nodes: readonly AncestorLinkSource[]) => {
    for (const node of nodes) {
      if (!node.children) {
        continue;
      }
      for (const child of node.children) {
        parentById.set(child.entityId, node.entityId);
      }
      indexChildren(node.children);
    }
  };
  indexChildren(targets);

  return parentById;
};

export const getCopyToMatterRootEntities = (
  entities: readonly CopyToMatterEntity[],
): CopyToMatterEntity[] => {
  const selectedIds = new Set(entities.map((entity) => entity.entityId));

  return entities.filter(
    (entity) => !entity.ancestorIds.some((id) => selectedIds.has(id)),
  );
};
