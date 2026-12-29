import type { ReactElement } from "react";

type OptionalAction = ReactElement | null | undefined | false;

/** Position is independent of colour. In a delete confirmation Delete is main. */
export type DecisionBarProps = {
  main: ReactElement;
  others?: readonly OptionalAction[];
  /** Stack on phones in a dialog or sheet. Inline bars use available space. */
  footer?: boolean;
} & (
  | { destructive?: OptionalAction; start?: never }
  | { start?: OptionalAction; destructive?: never }
);

export const decisionActions = (
  { main, others = [], destructive, start }: DecisionBarProps,
  stacked: boolean,
) => {
  const primary = { id: "main", control: main };
  const secondary = others.flatMap((control, index) =>
    control !== false && control !== null && control !== undefined
      ? [{ id: `other:${control.key ?? index}`, control }]
      : [],
  );
  const leading = start ?? destructive;
  const separate =
    leading !== false && leading !== null && leading !== undefined
      ? [{ id: leading === start ? "start" : "destructive", control: leading }]
      : [];
  return stacked
    ? [primary, ...secondary, ...separate]
    : [...separate, ...secondary, primary];
};

export const stackDecisions = (
  available: number,
  required: number,
  count: number,
  phoneFooter: boolean,
) => count > 1 && (phoneFooter || (available > 0 && required > available));
