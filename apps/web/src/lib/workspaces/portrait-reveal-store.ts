import { create } from "zustand";

/*
 * The tables a reader chose to see on a phone held upright rather than
 * turning it sideways. Its own small store, so a table's loading view can read
 * it as well as the loaded table: a revealed view's loading view draws the
 * table's skeleton, not the rotate prompt it would otherwise flash. Nothing
 * here may reach the query client, the API or a popup; the route pending
 * closure test walks this module.
 *
 * Never persisted: the choice holds until the page reloads. The table store
 * drops a view's choice with the view's other records when the view or its
 * matter goes away.
 */

/** A table the choice belongs to: a saved view in its matter, or a results table. */
export type PortraitRevealRef = {
  workspaceId: string;
  viewId: string;
};

type PortraitRevealStore = {
  revealed: Readonly<Record<string, Readonly<Record<string, true>>>>;
  reveal: (ref: PortraitRevealRef) => void;
  /** Back to what an upright phone shows instead of the table. */
  conceal: (ref: PortraitRevealRef) => void;
  /** Forget every view of `workspaceId` that `keep` rejects. */
  forget: (workspaceId: string, keep: (viewId: string) => boolean) => void;
};

export const usePortraitRevealStore = create<PortraitRevealStore>()(
  (set, get) => ({
    revealed: {},
    reveal: ({ workspaceId, viewId }) => {
      if (get().revealed[workspaceId]?.[viewId]) {
        return;
      }
      set((state) => ({
        revealed: {
          ...state.revealed,
          [workspaceId]: { ...state.revealed[workspaceId], [viewId]: true },
        },
      }));
    },
    conceal: ({ workspaceId, viewId }) => {
      get().forget(workspaceId, (id) => id !== viewId);
    },
    forget: (workspaceId, keep) => {
      const views = get().revealed[workspaceId];
      if (views === undefined) {
        return;
      }
      const kept = Object.fromEntries(
        Object.entries(views).filter(([viewId]) => keep(viewId)),
      );
      if (Object.keys(kept).length === Object.keys(views).length) {
        return;
      }
      set((state) => {
        const others = Object.fromEntries(
          Object.entries(state.revealed).filter(([id]) => id !== workspaceId),
        );
        return {
          revealed:
            Object.keys(kept).length === 0
              ? others
              : { ...others, [workspaceId]: kept },
        };
      });
    },
  }),
);

/** Whether the reader chose to see `ref`'s table upright. */
export const usePortraitRevealed = ({
  workspaceId,
  viewId,
}: PortraitRevealRef): boolean =>
  usePortraitRevealStore(
    (state) => state.revealed[workspaceId]?.[viewId] === true,
  );
