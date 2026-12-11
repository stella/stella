import { beforeEach, expect, test } from "bun:test";

import {
  SEARCH_DIALOG_STATES,
  useSearchDialogStore,
} from "./search-dialog-store";

beforeEach(() => {
  useSearchDialogStore.setState({
    state: SEARCH_DIALOG_STATES.idle,
    handedOverQuery: null,
  });
});

test("handing a query over opens the dialog with that query", () => {
  useSearchDialogStore.getState().openWithQuery("y comb");
  const { state, handedOverQuery } = useSearchDialogStore.getState();
  expect(state).toBe(SEARCH_DIALOG_STATES.open);
  expect(handedOverQuery).toBe("y comb");
});

test("closing the dialog forgets the handed-over query, by button or shortcut", () => {
  const store = useSearchDialogStore.getState();
  store.openWithQuery("y comb");
  store.setOpen(false);
  expect(useSearchDialogStore.getState().handedOverQuery).toBeNull();
  store.openWithQuery("y comb");
  store.toggle();
  expect(useSearchDialogStore.getState()).toMatchObject({
    state: SEARCH_DIALOG_STATES.closed,
    handedOverQuery: null,
  });
});

test("opening without a query hands nothing over", () => {
  const store = useSearchDialogStore.getState();
  store.toggle();
  expect(useSearchDialogStore.getState()).toMatchObject({
    state: SEARCH_DIALOG_STATES.open,
    handedOverQuery: null,
  });
  store.setOpen(false);
  store.setOpen(true);
  expect(useSearchDialogStore.getState().handedOverQuery).toBeNull();
});
