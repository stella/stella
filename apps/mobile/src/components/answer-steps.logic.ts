import { panic } from "better-result";

import type { AnswerStep } from "@/state/chat-answer";

type LocalStep = Extract<AnswerStep, { type: "local" }>;

/** What a step's row shows besides its title. */
export type StepRowView = {
  /** What the step was about, or that it never ran; none when it says
   *  nothing more. */
  readonly detail: string | null;
  /** Whether its title reads muted: a step that failed or never ran, as the
   *  web draws neither as a step that did its work. */
  readonly muted: boolean;
};

/**
 * How a step's row reads. A step its turn ended before it started says so,
 * a tool's and a coding agent's alike, in place of what it was about.
 */
export const stepRowView = (
  step: AnswerStep,
  words: {
    /** That the step did not run. */
    notStarted: string;
    /** What a coding agent's step was about (`useLocalRunSubtitleText`). */
    subtitle: (subtitle: LocalStep["subtitle"]) => string | null;
  },
): StepRowView => {
  switch (step.type) {
    case "reasoning":
      return { detail: step.text === "" ? null : step.text, muted: false };
    case "tool":
    case "local": {
      const muted = step.status === "failed" || step.status === "notStarted";
      if (step.status === "notStarted") {
        return { detail: words.notStarted, muted };
      }
      // A subagent started inside another names what it was started for.
      return {
        detail: step.type === "local" ? words.subtitle(step.subtitle) : null,
        muted,
      };
    }
    default:
      step satisfies never;
      return panic("Unhandled answer step");
  }
};
