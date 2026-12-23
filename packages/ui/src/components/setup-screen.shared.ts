// What a setup screen's actions are, shared by its web and React Native
// frames, so "one main action, and a reason when it has to wait" is a type
// and not a habit.

import type { ReactNode } from "react";

type SetupActionLook = {
  /** Under way: a spinner shows and it cannot act again. */
  busy?: boolean | undefined;
  icon?: ReactNode;
  label: string;
  /** Why it cannot act right now: a save under way, or an answer only the
   *  person can give. It is never held back without saying so. */
  waitingFor?: string | undefined;
};

/** One of a setup screen's actions. */
export type SetupAction = SetupActionLook & { onAct: () => void };

/** The main action of a screen that is a form: it submits the form. */
export type SetupSubmit = SetupActionLook & { submits: true };

/** What stands in the main action's place while a step holds nothing to save:
 *  it goes on without an answer. */
export type SetupSkip = SetupActionLook & { onAct: () => void; skips: true };
