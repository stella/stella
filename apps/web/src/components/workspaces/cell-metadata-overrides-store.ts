import { create } from "zustand";

import { REVIEW_FLAG, type ReviewFlag } from "@stll/api-contract";

import { followStorageOwner } from "@/lib/account/user-scoped-storage";

export type CellTarget = {
  workspaceId: string;
  entityId: string;
  propertyId: string;
};

export const cellOverrideKey = ({
  workspaceId,
  entityId,
  propertyId,
}: CellTarget) => `cell-metadata:${workspaceId}:${entityId}:${propertyId}`;

// A patch names only the flags the reviewer touched. Object identity is its
// revision, including when a later edit returns to the same visible value.
export type CellEdit = {
  flags: ReadonlyMap<ReviewFlag, boolean>;
  /** An explicit choice takes precedence over an earlier verification. */
  locked?: boolean;
};

export const requestedLock = (edit: CellEdit) =>
  edit.locked ??
  (edit.flags.get(REVIEW_FLAG.VERIFIED) === true ? true : undefined);

type CellOverride = {
  pending: CellEdit | undefined;
  queued: CellEdit | undefined;
};

type State = {
  overrides: Record<string, CellOverride>;
  queue: (key: string, edit: CellEdit) => CellEdit | undefined;
  claim: (key: string, edit: CellEdit) => boolean;
  settle: (
    key: string,
    edit: CellEdit,
    outcome: "saved" | "refused" | "uncertain",
  ) => CellEdit | undefined;
};

const patch = (
  flags: ReadonlyMap<ReviewFlag, boolean>,
  locked: boolean | undefined,
): CellEdit | undefined =>
  locked === undefined && flags.size === 0
    ? undefined
    : {
        flags,
        ...(locked !== undefined && { locked }),
      };

const combine = (previous: CellEdit | undefined, edit: CellEdit) => {
  const flags = new Map(previous?.flags);
  for (const [flag, active] of edit.flags) {
    // Opposite toggles cancel only before dispatch. Once sent, the inverse
    // must reach the server even when it matches the last query result.
    if (flags.get(flag) === !active) {
      flags.delete(flag);
    } else {
      flags.set(flag, active);
    }
  }
  const verifying = edit.flags.get(REVIEW_FLAG.VERIFIED) === true;
  return patch(
    flags,
    edit.locked ??
      (verifying && previous?.locked === false ? undefined : previous?.locked),
  );
};

// A refused add never took effect. Sending its undo could instead remove a
// collaborator's flag. Keep independent edits and explicit repeat requests.
const withoutUndo = (refused: CellEdit, queued: CellEdit) => {
  const flags = new Map(queued.flags);
  for (const [flag, active] of refused.flags) {
    if (flags.get(flag) === !active) {
      flags.delete(flag);
    }
  }
  const lock = requestedLock(refused);
  return patch(
    flags,
    lock !== undefined && queued.locked === !lock ? undefined : queued.locked,
  );
};

export const cellValues = (
  override: CellOverride | undefined,
  server: { manualFlags: readonly ReviewFlag[]; locked: boolean },
) => {
  const flags = new Set(server.manualFlags);
  let locked = server.locked;
  if (override) {
    for (const edit of [override.pending, override.queued]) {
      if (!edit) {
        continue;
      }
      locked = requestedLock(edit) ?? locked;
      for (const [flag, active] of edit.flags) {
        if (active) {
          flags.add(flag);
        } else {
          flags.delete(flag);
        }
      }
    }
  }
  return { manualFlags: [...flags].toSorted(), locked };
};

// A menu, a table cell and a Kanban card share one in-flight write. Only its
// owner can release it and take the latest edit queued behind it.
export const useCellMetadataOverridesStore = create<State>((set, get) => {
  const replace = (key: string, cell: CellOverride) => {
    const { overrides } = get();
    if (!cell.queued && !cell.pending) {
      const { [key]: _removed, ...rest } = overrides;
      set({ overrides: rest });
      return;
    }
    set({ overrides: { ...overrides, [key]: cell } });
  };
  return {
    overrides: {},
    queue: (key, edit) => {
      const cell = get().overrides[key];
      const queued = combine(cell?.queued, edit);
      replace(key, { pending: cell?.pending, queued });
      return queued;
    },
    claim: (key, edit) => {
      const cell = get().overrides[key];
      if (cell?.queued !== edit || cell.pending) {
        return false;
      }
      replace(key, { queued: undefined, pending: edit });
      return true;
    },
    settle: (key, edit, outcome) => {
      const cell = get().overrides[key];
      if (cell?.pending !== edit) {
        return undefined;
      }
      const pending =
        outcome === "refused" && cell.queued
          ? withoutUndo(edit, cell.queued)
          : cell.queued;
      replace(key, { pending, queued: undefined });
      return pending;
    },
  };
});

followStorageOwner(useCellMetadataOverridesStore);
