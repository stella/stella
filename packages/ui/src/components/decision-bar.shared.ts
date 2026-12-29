import { createContext } from "react";
import type { ReactElement } from "react";

export const DecisionFooterContext = createContext(false);

type OptionalAction = ReactElement | null | undefined | false;

/** Position is independent of colour. In a delete confirmation Delete is main. */
export type DecisionBarProps = {
  main: ReactElement;
  others?: readonly OptionalAction[];
  destructive?: OptionalAction;
};

export const decisionActions = (
  { main, others = [], destructive }: DecisionBarProps,
  stacked: boolean,
) => {
  const primary = { id: "main", control: main };
  const secondary = others.flatMap((control, index) =>
    control !== false && control !== null && control !== undefined
      ? [{ id: `other:${control.key ?? index}`, control }]
      : [],
  );
  const separate =
    destructive !== false && destructive !== null && destructive !== undefined
      ? [{ id: "destructive", control: destructive }]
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
