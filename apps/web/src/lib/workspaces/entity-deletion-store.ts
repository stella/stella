import { create } from "zustand";

import type { DeleteEntitiesVars } from "@/lib/workspaces/mutations/entities.logic";

/**
 * Items somebody asked to delete, waiting for their answer. A store because
 * the deletion starts only after its notice closes: by then the row or menu it
 * came from can be gone, and the server may still have to ask again.
 */
export type EntityDeletionRequest = {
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

type EntityDeletionState = {
  requests: readonly QueuedDeletion[];
  nextId: number;
  ask: (request: EntityDeletionRequest) => void;
  close: (id: number) => void;
  finishClosing: (id: number) => void;
  clear: () => void;
};

export const useEntityDeletionStore = create<EntityDeletionState>((set) => ({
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
}));
