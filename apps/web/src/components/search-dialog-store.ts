import { create } from "zustand";

export const SEARCH_DIALOG_STATES = {
  // Never opened this session: the sidebar has not loaded the dialog yet.
  idle: "idle",
  open: "open",
  closed: "closed",
} as const;

type SearchDialogState =
  (typeof SEARCH_DIALOG_STATES)[keyof typeof SEARCH_DIALOG_STATES];

type SearchDialogStore = {
  state: SearchDialogState;
  /** A query another surface handed over for the open dialog to search. */
  handedOverQuery: string | null;
  /** Opens the dialog searching `query`, as if the reader had typed it. */
  openWithQuery: (query: string) => void;
  setOpen: (open: boolean) => void;
  toggle: () => void;
};

const CLOSED = {
  state: SEARCH_DIALOG_STATES.closed,
  // Closing forgets the handed-over query, so a dialog mounted again later
  // never replays it.
  handedOverQuery: null,
} as const;

/**
 * The search dialog lives in the sidebar, but a page whose own search came
 * up empty hands its query on to it ("Show all in search"). The store lets
 * that page open the dialog without threading callbacks through the shell.
 */
export const useSearchDialogStore = create<SearchDialogStore>()((set) => ({
  state: SEARCH_DIALOG_STATES.idle,
  handedOverQuery: null,
  openWithQuery: (query) =>
    set({ state: SEARCH_DIALOG_STATES.open, handedOverQuery: query }),
  setOpen: (open) => set(open ? { state: SEARCH_DIALOG_STATES.open } : CLOSED),
  toggle: () =>
    set((current) =>
      current.state === SEARCH_DIALOG_STATES.open
        ? CLOSED
        : { state: SEARCH_DIALOG_STATES.open },
    ),
}));
