import type { ReactElement } from "react";

type OptionalAction = ReactElement | null | undefined | false;

const hasAction = (action: OptionalAction): action is ReactElement =>
  action !== null && action !== undefined && action !== false;

/** Position is independent of colour. In a delete confirmation Delete is main. */
export type DecisionBarProps = {
  others?: readonly OptionalAction[];
  /** Stack on phones in a dialog or sheet. Inline bars use available space. */
  footer?: boolean;
} &
  // Keep Cancel mounted while the main action becomes available.
  (
    | { main: ReactElement; cancel?: OptionalAction }
    | { main?: OptionalAction; cancel: ReactElement }
  ) &
  (
    | { destructive?: OptionalAction; start?: never }
    | { start?: OptionalAction; destructive?: never }
  );

export const decisionActions = (
  { main, cancel, others = [], destructive, start }: DecisionBarProps,
  stacked: boolean,
) => {
  const primary = hasAction(main) ? [{ id: "main", control: main }] : [];
  const back = hasAction(cancel) ? [{ id: "cancel", control: cancel }] : [];
  const secondary = others.flatMap((control, index) =>
    hasAction(control)
      ? [{ id: `other:${control.key ?? index}`, control }]
      : [],
  );
  const leading = start ?? destructive;
  const separate = hasAction(leading)
    ? [{ id: leading === start ? "start" : "destructive", control: leading }]
    : [];
  if (!stacked) {
    return hasAction(start)
      ? [...separate, ...secondary, ...back, ...primary]
      : [...separate, ...back, ...secondary, ...primary];
  }
  // With a fourth choice the start action pairs with the alternative.
  // A destructive action always remains separate below the way back.
  if (hasAction(start) && hasAction(cancel) && secondary.length > 0) {
    return [...primary, ...secondary, ...separate, ...back];
  }
  return [...primary, ...secondary, ...back, ...separate];
};

export const stackDecisions = (
  available: number,
  required: number,
  count: number,
  phoneFooter: boolean,
) => phoneFooter || (count > 1 && available > 0 && required > available);
