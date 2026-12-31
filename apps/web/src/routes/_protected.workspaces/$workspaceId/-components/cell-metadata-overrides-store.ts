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
export type CellChange = {
  flags: ReadonlyMap<ReviewFlag, boolean>;
  locked?: boolean;
};

type FlagIntent = {
  active: boolean;
  against: "server" | "optimistic";
};

export type CellEdit = {
  flags: ReadonlyMap<ReviewFlag, FlagIntent>;
  lock:
    (FlagIntent & { order: "explicit" | "before-verification" }) | undefined;
};

const verifies = (flags: CellEdit["flags"]) =>
  flags.get(REVIEW_FLAG.VERIFIED)?.active === true;

export const requestedLock = ({ flags, lock }: CellEdit) => {
  if (lock?.order === "explicit") {
    return lock.active;
  }
  return verifies(flags) ? true : lock?.active;
};

type ServerCell = { manualFlags: readonly ReviewFlag[]; locked: boolean };

type CellOverride = {
  refreshing?: CellEdit | undefined;
  pending: CellEdit | undefined;
  queued: CellEdit | undefined;
};

type State = {
  overrides: Record<string, CellOverride>;
  queue: (
    key: string,
    edit: CellChange,
    server: ServerCell,
  ) => CellEdit | undefined;
  retain: (key: string, edit: CellEdit) => CellEdit | undefined;
  reconcile: (key: string, held: CellEdit) => void;
  claim: (key: string, edit: CellEdit) => boolean;
  settle: (
    key: string,
    edit: CellEdit,
    outcome: "saved" | "refused" | "uncertain",
  ) => CellEdit | undefined;
};

const patch = (
  flags: CellEdit["flags"],
  lock: CellEdit["lock"],
): CellEdit | undefined =>
  lock === undefined && flags.size === 0 ? undefined : { flags, lock };

const combine = (
  cell: CellOverride | undefined,
  edit: CellChange,
  server: ServerCell,
) => {
  const previous = cell?.queued;
  const flags = new Map(previous?.flags);
  for (const [flag, active] of edit.flags) {
    // Capture what was visible when the reviewer acted. A later server
    // echo must not turn an undo into a removal of a collaborator's flag.
    const against =
      server.manualFlags.includes(flag) === active ? "optimistic" : "server";
    const baseline =
      cell?.pending?.flags.get(flag)?.active ??
      cell?.refreshing?.flags.get(flag)?.active ??
      server.manualFlags.includes(flag);
    if (baseline === active && flags.get(flag)?.active === !active) {
      flags.delete(flag);
    } else {
      flags.set(flag, { active, against });
    }
  }
  let lock = previous?.lock;
  if (edit.locked !== undefined) {
    lock = {
      active: edit.locked,
      against: server.locked === edit.locked ? "optimistic" : "server",
      order: "explicit",
    };
  } else if (edit.flags.get(REVIEW_FLAG.VERIFIED) && lock) {
    lock = { ...lock, order: "before-verification" };
  }
  return patch(flags, lock);
};

const withoutUndo = (refused: CellEdit, queued: CellEdit) => {
  const flags = new Map(queued.flags);
  for (const [flag, { active }] of refused.flags) {
    const next = flags.get(flag);
    if (next?.against === "optimistic" && next.active !== active) {
      flags.delete(flag);
    }
  }
  const lock = requestedLock(refused);
  // An explicit unlock after verification also overrides the implied lock.
  const onlyUndo =
    queued.lock?.against === "optimistic" &&
    !verifies(flags) &&
    lock !== undefined &&
    requestedLock(queued) === !lock;
  return patch(flags, onlyUndo ? undefined : queued.lock);
};

export const cellValues = (
  override: CellOverride | undefined,
  server: ServerCell,
) => {
  const flags = new Set(server.manualFlags);
  let locked = server.locked;
  if (override) {
    for (const edit of [
      override.refreshing,
      override.pending,
      override.queued,
    ]) {
      if (!edit) {
        continue;
      }
      locked = requestedLock(edit) ?? locked;
      for (const [flag, { active }] of edit.flags) {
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
    if (!cell.queued && !cell.pending && !cell.refreshing) {
      const { [key]: _removed, ...rest } = overrides;
      set({ overrides: rest });
      return;
    }
    set({ overrides: { ...overrides, [key]: cell } });
  };
  return {
    overrides: {},
    queue: (key, edit, server) => {
      const cell = get().overrides[key];
      const queued = combine(cell, edit, server);
      replace(key, {
        refreshing: cell?.refreshing,
        pending: cell?.pending,
        queued,
      });
      return queued;
    },
    claim: (key, edit) => {
      const cell = get().overrides[key];
      if (cell?.queued !== edit || cell.pending) {
        return false;
      }
      replace(key, { ...cell, queued: undefined, pending: edit });
      return true;
    },
    retain: (key, edit) => {
      const cell = get().overrides[key];
      if (cell?.pending !== edit) {
        return undefined;
      }
      const previous = cell.refreshing;
      const locked =
        requestedLock(edit) ?? (previous && requestedLock(previous));
      const refreshing: CellEdit = {
        flags: previous
          ? new Map([...previous.flags, ...edit.flags])
          : edit.flags,
        lock:
          locked === undefined
            ? undefined
            : { active: locked, against: "server", order: "explicit" },
      };
      replace(key, { ...cell, refreshing });
      return refreshing;
    },
    reconcile: (key, held) => {
      const cell = get().overrides[key];
      if (cell?.refreshing === held) {
        replace(key, { ...cell, refreshing: undefined });
      }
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
      replace(key, { ...cell, pending, queued: undefined });
      return pending;
    },
  };
});

followStorageOwner(useCellMetadataOverridesStore);
