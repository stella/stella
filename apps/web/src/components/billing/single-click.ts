import type { MouseEvent } from "react";

/** How soon after a press the next one belongs to it, as systems count. */
export const DOUBLE_PRESS_MS = 500;

/** How far apart the two taps of one finger may land. */
const DOUBLE_PRESS_PX = 40;

type Press = Pick<
  MouseEvent<HTMLElement>,
  "clientX" | "clientY" | "detail" | "timeStamp"
>;

/** The last guarded press of a page: the next may be on another button. */
const lastPresses = new WeakMap<Document, Press>();

const isRepeat = (press: Press, last: Press | undefined) =>
  press.detail > 1 ||
  (last !== undefined &&
    press.timeStamp - last.timeStamp <= DOUBLE_PRESS_MS &&
    Math.hypot(press.clientX - last.clientX, press.clientY - last.clientY) <=
      DOUBLE_PRESS_PX);

/**
 * Another button takes the place of the one just pressed, as the next step or
 * the next row does, so the second click of a double click would land on it.
 *
 * A browser counts that click as 2, but not every browser counts taps, so two
 * presses at one point in quick succession are also one. A key press has no
 * count and no point, and always acts.
 */
export const onSingleClick =
  (action: () => void) =>
  ({
    clientX,
    clientY,
    currentTarget,
    detail,
    timeStamp,
  }: MouseEvent<HTMLElement>) => {
    if (detail > 0) {
      const press = { clientX, clientY, detail, timeStamp };
      const page = currentTarget.ownerDocument;
      const last = lastPresses.get(page);
      lastPresses.set(page, press);
      if (isRepeat(press, last)) {
        return;
      }
    }
    action();
  };
