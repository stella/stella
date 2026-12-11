import { create } from "zustand";

export const SEARCH_DIALOG_STATES = {
  // Never opened this session: the sidebar has not loaded the dialog yet.
  idle: "idle",
  open: "open",
  closed: "closed",
} as const;

type SearchDialogState =
  (typeof SEARCH_DIALOG_STATES)[keyof typeof SEARCH_DIALOG_STATES];

/**
 * The latest query another surface handed over. `id` keys the dialog, so
 * each hand-off mounts a fresh dialog seeded with `query`: no scope, filter
 * or pending keystroke from an earlier visit can hide the hits. Closing
 * keeps the id (the mounted dialog stays, and its close actions run) but
 * drops the query, so a later remount never replays it.
 */
export type SearchDialogHandOff = {
  readonly id: number;
  readonly query: string;
};

type SearchDialogStore = {
  state: SearchDialogState;
  handOff: SearchDialogHandOff;
  /** Opens a fresh dialog searching `query`, as if the reader had typed it. */
  openWithQuery: (query: string) => void;
  setOpen: (open: boolean) => void;
  toggle: () => void;
};

const spent = ({ id }: SearchDialogHandOff): SearchDialogHandOff => ({
  id,
  query: "",
});

/**
 * The search dialog lives in the sidebar, but a page whose own search came
 * up empty hands its query on to it ("Show all results in search"). The
 * store lets that page open the dialog without threading callbacks through
 * the shell.
 */
export const useSearchDialogStore = create<SearchDialogStore>()((set) => ({
  state: SEARCH_DIALOG_STATES.idle,
  handOff: { id: 0, query: "" },
  openWithQuery: (query) =>
    set(({ handOff }) => ({
      state: SEARCH_DIALOG_STATES.open,
      handOff: { id: handOff.id + 1, query },
    })),
  setOpen: (open) =>
    set(({ handOff }) =>
      open
        ? { state: SEARCH_DIALOG_STATES.open }
        : { state: SEARCH_DIALOG_STATES.closed, handOff: spent(handOff) },
    ),
  toggle: () =>
    set(({ state, handOff }) =>
      state === SEARCH_DIALOG_STATES.open
        ? { state: SEARCH_DIALOG_STATES.closed, handOff: spent(handOff) }
        : { state: SEARCH_DIALOG_STATES.open },
    ),
}));
