import { useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import { observeAuthQueryOwner } from "@/lib/account/auth-query-owner";
import type { AuthQueryOwner } from "@/lib/account/session-owner";
import type { DeleteEntitiesVars } from "@/lib/workspaces/mutations/entities.logic";

/**
 * Items somebody asked to delete, waiting for their answer. A store because
 * the deletion starts only after its notice closes: by then the row or menu it
 * came from can be gone, and the server may still have to ask again.
 */
type EntityDeletionRequest = {
  workspaceId: string;
  entityIds: readonly string[];
  /** Null for several items at once. */
  name: DeleteEntitiesVars["name"];
  /** The server refused this deletion because of text saved meanwhile. */
  askedAgain?: boolean;
  returnFocus?: HTMLElement | null;
};

export type QueuedDeletion = EntityDeletionRequest & {
  id: number;
  /** A closing question stays until its dialog has finished its motion. */
  status: "open" | "closing";
};

type PendingBatch = {
  owner: AuthQueryOwner;
  workspaceId: string;
  entityIds: readonly string[];
};

type EntityDeletionState = {
  pending: readonly PendingBatch[];
  reserve: (batch: PendingBatch) => (() => void) | undefined;
  requests: readonly QueuedDeletion[];
  nextId: number;
  ask: (request: EntityDeletionRequest) => void;
  close: (id: number) => void;
  finishClosing: (id: number) => void;
  clear: () => void;
};

export const useEntityDeletionStore = create<EntityDeletionState>(
  (set, get) => ({
    pending: [],
    reserve: (batch) => {
      const ids = new Set(batch.entityIds);
      if (
        get().pending.some(
          (other) =>
            other.owner === batch.owner &&
            other.workspaceId === batch.workspaceId &&
            other.entityIds.some((id) => ids.has(id)),
        )
      ) {
        return undefined;
      }
      set(({ pending }) => ({ pending: [...pending, batch] }));
      return () =>
        set(({ pending }) => ({
          pending: pending.filter((other) => other !== batch),
        }));
    },
    requests: [],
    nextId: 1,
    ask: (request) =>
      set(({ requests, nextId }) => ({
        requests: [...requests, { ...request, id: nextId, status: "open" }],
        nextId: nextId + 1,
      })),
    close: (id) =>
      set(({ requests }) => ({
        requests: requests.map((request) =>
          request.id === id ? { ...request, status: "closing" } : request,
        ),
      })),
    finishClosing: (id) =>
      set(({ requests }) => ({
        requests: requests.filter((request) => request.id !== id),
      })),
    clear: () => set({ requests: [] }),
  }),
);

// Keep the server pages intact. Undo reveals the latest rows even if a
// background refresh replaced them while the notice was open.
export const usePendingEntityDeletes = (workspaceId: string) => {
  const owner = observeAuthQueryOwner(useQueryClient());
  return useEntityDeletionStore(
    useShallow(
      ({ pending }) =>
        new Set(
          pending.flatMap((batch) =>
            batch.owner === owner && batch.workspaceId === workspaceId
              ? batch.entityIds
              : [],
          ),
        ),
    ),
  );
};

export const visibleEntityRows = <Row extends { entityId: string }>(
  pages: readonly { entities: readonly Row[] }[],
  pending: ReadonlySet<string>,
) =>
  pages.flatMap(({ entities }) =>
    pending.size === 0
      ? entities
      : entities.filter(({ entityId }) => !pending.has(entityId)),
  );
