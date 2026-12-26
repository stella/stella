import type { ComponentProps } from "react";

import { Button } from "@stll/ui/button";

import { onSingleClick } from "@/components/billing/single-click";

type DecisionButtonProps = Omit<
  ComponentProps<typeof Button>,
  "onClick" | "size"
> & {
  /** Sends the decision; one press decides once. */
  onDecide: () => void;
};

/**
 * Every button on an approval page that approves or returns work. A decided
 * row leaves the list and the next one moves under the pointer, so the second
 * click of a double click must decide nothing, on whichever row it lands.
 */
export const DecisionButton = ({ onDecide, ...props }: DecisionButtonProps) => (
  <Button {...props} onClick={onSingleClick(onDecide)} size="sm" />
);
