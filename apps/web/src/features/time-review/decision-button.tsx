import type { ComponentProps, MouseEvent } from "react";

import { Button } from "@stll/ui/button";

type DecisionButtonProps = Omit<
  ComponentProps<typeof Button>,
  "onClick" | "size"
> & {
  /** Sends the decision; one press decides once. */
  onDecide: () => void;
};

/** How soon after a press the next one belongs to it, as systems count. */
const DOUBLE_PRESS_MS = 500;

/** How far apart the two taps of one finger may land. */
const DOUBLE_PRESS_PX = 40;

type Press = Pick<
  MouseEvent<HTMLElement>,
  "clientX" | "clientY" | "detail" | "timeStamp"
>;

/** The last press on any decision of a page: the next may be on another row. */
const lastPresses = new WeakMap<Document, Press>();

const isRepeat = (press: Press, last: Press | undefined) =>
  press.detail > 1 ||
  (last !== undefined &&
    press.timeStamp - last.timeStamp <= DOUBLE_PRESS_MS &&
    Math.hypot(press.clientX - last.clientX, press.clientY - last.clientY) <=
      DOUBLE_PRESS_PX);

/**
 * Every button on an approval page that approves or returns work. A decided
 * row leaves the list and the next one moves under the pointer, so the second
 * click of a double click must decide nothing, on whichever row it lands.
 *
 * A browser counts that click as 2, but not every browser counts taps, so two
 * presses at one point in quick succession are also one. A key press has no
 * count and no point, and always decides.
 */
export const DecisionButton = ({ onDecide, ...props }: DecisionButtonProps) => (
  <Button
    {...props}
    onClick={({ clientX, clientY, currentTarget, detail, timeStamp }) => {
      if (detail > 0) {
        const press = { clientX, clientY, detail, timeStamp };
        const page = currentTarget.ownerDocument;
        const last = lastPresses.get(page);
        lastPresses.set(page, press);
        if (isRepeat(press, last)) {
          return;
        }
      }
      onDecide();
    }}
    size="sm"
  />
);
