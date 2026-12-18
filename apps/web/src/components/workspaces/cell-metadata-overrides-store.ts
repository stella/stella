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
  lock: "lock" | "unlock" | "unlock-before-verification" | undefined;
};

const verifies = (flags: CellEdit["flags"]) =>
  flags.get(REVIEW_FLAG.VERIFIED)?.active === true;

export const requestedLock = ({ flags, lock }: CellEdit) => {
  if (lock === "unlock") {
    return false;
  }
  if (lock === "lock" || verifies(flags)) {
    return true;
  }
  return lock === "unlock-before-verification" ? false : undefined;
};

type CellOverride = {
  pending: CellEdit | undefined;
  queued: CellEdit | undefined;
};

type State = {
  overrides: Record<string, CellOverride>;
  queue: (
    key: string,
    edit: CellChange,
    serverFlags: readonly ReviewFlag[],
  ) => CellEdit | undefined;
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
  previous: CellEdit | undefined,
  edit: CellChange,
  serverFlags: readonly ReviewFlag[],
) => {
  const flags = new Map(previous?.flags);
  for (const [flag, active] of edit.flags) {
    // Capture what was visible when the reviewer acted. A later server
    // echo must not turn an undo into a removal of a collaborator's flag.
    const against =
      serverFlags.includes(flag) === active ? "optimistic" : "server";
    if (against === "optimistic" && flags.get(flag)?.active === !active) {
      flags.delete(flag);
    } else {
      flags.set(flag, { active, against });
    }
  }
  let lock = previous?.lock;
  if (edit.locked !== undefined) {
    lock = edit.locked ? "lock" : "unlock";
  } else if (edit.flags.get(REVIEW_FLAG.VERIFIED) && lock === "unlock") {
    lock = "unlock-before-verification";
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
    !verifies(flags) && lock !== undefined && requestedLock(queued) === !lock;
  return patch(flags, onlyUndo ? undefined : queued.lock);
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
    if (!cell.queued && !cell.pending) {
      const { [key]: _removed, ...rest } = overrides;
      set({ overrides: rest });
      return;
    }
    set({ overrides: { ...overrides, [key]: cell } });
  };
  return {
    overrides: {},
    queue: (key, edit, serverFlags) => {
      const cell = get().overrides[key];
      const queued = combine(cell?.queued, edit, serverFlags);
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
