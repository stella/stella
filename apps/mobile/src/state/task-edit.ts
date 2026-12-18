import type { Result } from "better-result";

import type { ApiError } from "@/state/api-request";
import type { TaskChange } from "@/state/tasks";

/** The fields a change can move, as last saved or shown. */
type TaskValues = {
  readonly name: string;
  readonly status: string;
  readonly priority: string;
  readonly dueDate: string | null;
};

export const applyTaskChange = (
  values: TaskValues,
  change: TaskChange,
): TaskValues => ({
  ...values,
  [change.type]: change.value,
});

export type TaskDraft = {
  readonly saved: TaskValues;
  readonly name: {
    readonly text: string;
    readonly issue: ApiError | "unsaved" | null;
  };
};

export const taskDraft = (saved: TaskValues): TaskDraft => ({
  saved,
  name: { text: saved.name, issue: null },
});

export const taskNameChange = ({
  saved,
  text,
}: {
  saved: string;
  text: string;
}): TaskChange | null => {
  const value = text.trim();
  return value === saved ? null : { type: "name", value };
};

type TaskEditResult = {
  change: TaskChange;
  submitted: TaskDraft["name"];
  saved: Result<void, ApiError>;
};

/** Only the exact submitted draft can be normalized or marked as failed. */
export const settleTaskEdit = (
  current: TaskDraft,
  { change, submitted, saved }: TaskEditResult,
): TaskDraft => {
  const values = saved.isOk()
    ? applyTaskChange(current.saved, change)
    : current.saved;
  if (change.type !== "name") {
    return { saved: values, name: current.name };
  }
  if (current.name !== submitted) {
    // A native edit can race the disabled render. Its blur could not start a
    // second write. Offer Retry only if the latest text still needs saving.
    const { text } = current.name;
    return {
      saved: values,
      name: { text, issue: text.trim() === values.name ? null : "unsaved" },
    };
  }
  return {
    saved: values,
    name: saved.isOk()
      ? { text: change.value, issue: null }
      : { text: submitted.text, issue: saved.error },
  };
};
