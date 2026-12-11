import { beforeEach, expect, test } from "bun:test";

import {
  SEARCH_DIALOG_STATES,
  useSearchDialogStore,
} from "./search-dialog-store";

const snapshot = () => {
  const { state, handOff } = useSearchDialogStore.getState();
  return { state, handOff };
};

beforeEach(() => {
  useSearchDialogStore.setState({
    state: SEARCH_DIALOG_STATES.idle,
    handOff: { id: 0, query: "" },
  });
});

test("handing a query over opens a fresh dialog seeded with it", () => {
  useSearchDialogStore.getState().openWithQuery("y comb");
  expect(snapshot()).toEqual({
    state: SEARCH_DIALOG_STATES.open,
    handOff: { id: 1, query: "y comb" },
  });
});

test("every hand-off mounts a fresh dialog, even with the same query", () => {
  const store = useSearchDialogStore.getState();
  store.openWithQuery("y comb");
  store.setOpen(false);
  store.openWithQuery("y comb");
  expect(snapshot().handOff).toEqual({ id: 2, query: "y comb" });
});

test("closing keeps the mounted dialog but never replays its query", () => {
  const store = useSearchDialogStore.getState();
  store.openWithQuery("y comb");
  store.setOpen(false);
  expect(snapshot()).toEqual({
    state: SEARCH_DIALOG_STATES.closed,
    handOff: { id: 1, query: "" },
  });
  store.openWithQuery("y comb");
  store.toggle();
  expect(snapshot()).toEqual({
    state: SEARCH_DIALOG_STATES.closed,
    handOff: { id: 2, query: "" },
  });
});

test("opening by button or shortcut keeps the mounted dialog", () => {
  const store = useSearchDialogStore.getState();
  store.toggle();
  store.setOpen(false);
  store.setOpen(true);
  expect(snapshot()).toEqual({
    state: SEARCH_DIALOG_STATES.open,
    handOff: { id: 0, query: "" },
  });
});
