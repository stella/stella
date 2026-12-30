import { createContext, use, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

type Choices = ReadonlyMap<string, boolean>;
const StepChoices = createContext<
  readonly [Choices, Dispatch<SetStateAction<Choices>>, Choices] | null
>(null);

/** Answering a permission request can join two groups, remounting their rows.
 * Keep the reader's choices with the message rather than the group. */
export const StepDisclosures = ({
  children,
  runs,
}: {
  children: ReactNode;
  runs: Choices;
}) => {
  const [byId, setById] = useState<Choices>(() => new Map());
  return <StepChoices value={[byId, setById, runs]}>{children}</StepChoices>;
};

export const useStepDisclosure = (id: string) => {
  const choices = use(StepChoices);
  const [standalone, setStandalone] = useState<boolean>();
  if (choices === null) {
    return [standalone, setStandalone] as const;
  }
  const [byId, setById, runs] = choices;
  const choose = (open: boolean) => {
    setById((previous) => new Map(previous).set(id, open));
  };
  // A merged list can be open for another warning. Do not expand
  // a row by default when its original list was explicitly closed.
  const closed = runs.get(`call:${id}`) === false;
  return [byId.get(id) ?? (closed ? false : undefined), choose] as const;
};
