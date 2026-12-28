import { useRef } from "react";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

type FocusAfterRowOptions = {
  /** Whether the row with the pressed button is there, or still at work. */
  shown: boolean;
  /** Where the keyboard goes on once the row has left. */
  findNext: () => HTMLElement | null | undefined;
};

/**
 * A button that leaves with its row takes the keyboard's place with it. `note`
 * says that the button was pressed here; once the row is gone, the focus goes
 * to `findNext`, unless the reader has moved it elsewhere. `forget` takes the
 * note back when the press failed, so a row that leaves later moves nothing.
 */
export const useFocusAfterRow = ({ findNext, shown }: FocusAfterRowOptions) => {
  const pressed = useRef(false);
  const moveFocus = useLatestCallback(() => {
    const { activeElement, body } = document;
    if (activeElement === null || activeElement === body) {
      findNext()?.focus({ preventScroll: true });
    }
  });
  useExternalSyncEffect(() => {
    if (!shown && pressed.current) {
      pressed.current = false;
      moveFocus();
    }
    return undefined;
  }, [moveFocus, shown]);
  return {
    note: () => {
      pressed.current = true;
    },
    forget: () => {
      pressed.current = false;
    },
  };
};
