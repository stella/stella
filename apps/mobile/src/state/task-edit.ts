import type { Result } from "better-result";
import type { Platform } from "react-native";
import type { Temporal } from "temporal-polyfill/full";

import type { ApiError } from "@/state/api-request";
import {
  chosenDueDate,
  DUE_CHOICES,
  dueChoiceOf,
  dueOf,
  taskDueCalendar,
} from "@/state/tasks";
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
    /** `renamed`: someone else renamed the task to `saved.name` meanwhile. */
    readonly issue: ApiError | "renamed" | "unsaved" | null;
  };
};

export const taskDraft = (saved: TaskValues): TaskDraft => ({
  saved,
  name: { text: saved.name, issue: null },
});

/** The draft over a task read again: a name typed but not saved stays. */
export const taskDraftOver = (
  current: TaskDraft | null,
  saved: TaskValues,
): TaskDraft => {
  if (current === null) {
    return taskDraft(saved);
  }
  const text = current.name.text.trim();
  if (text === current.saved.name || text === saved.name) {
    return taskDraft(saved);
  }
  return {
    saved,
    name: {
      text: current.name.text,
      // Told of a rename until the name is saved or corrected, however often
      // the task is read again.
      issue:
        saved.name === current.saved.name && current.name.issue !== "renamed"
          ? "unsaved"
          : "renamed",
    },
  };
};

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

type TaskDueControlOptions = {
  disabled: boolean;
  dueDate: string | null;
  onChange: (day: string | null) => void;
  picking: boolean;
  platform: typeof Platform.OS;
  setPicking: (open: boolean) => void;
  today: Temporal.PlainDate;
};

/** The iOS Due row is itself the calendar disclosure. Android offers
 * the calendar alongside the presets, and web offers only presets. */
export const taskDueControl = ({
  disabled,
  dueDate,
  onChange,
  picking,
  platform,
  setPicking,
  today,
}: TaskDueControlOptions) => {
  const shown = dueChoiceOf(dueDate, today);
  const expanded = picking && !disabled;
  const choose = (day: string | null) => {
    if (disabled) {
      return;
    }
    setPicking(false);
    if (day !== dueDate) {
      onChange(day);
    }
  };
  const presets = DUE_CHOICES.map(({ key, days }) => ({
    key,
    selected: shown === key,
    choose: () => choose(chosenDueDate({ days, picked: null }, today)),
  }));
  if (platform !== "ios" && !expanded) {
    const calendar = {
      key: "pick",
      selected: shown === "pick",
      choose: () => setPicking(true),
    } as const;
    return {
      type: "menu",
      shown,
      choices: platform === "web" ? presets : [...presets, calendar],
    } as const;
  }
  return {
    type: "inline",
    shown,
    onPress: () => {
      if (!disabled) {
        setPicking(!expanded);
      }
    },
    calendar: expanded
      ? { ...taskDueCalendar(dueDate, today), onChange: choose }
      : null,
    // UIDatePicker emits no change for a tap on its highlighted day.
    // Today still needs an explicit action when the task has no date.
    shortcuts:
      platform === "ios" ? presets.filter((choice) => !choice.selected) : [],
  } as const;
};

type TaskEditResult = {
  change: TaskChange;
  submitted: TaskDraft["name"];
  saved: Result<unknown, ApiError>;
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

/** Closed tasks keep their date without an urgency label. */
export const taskDueEmphasis = (
  date: string | null,
  today: Temporal.PlainDate,
  closed: boolean,
) => {
  if (closed) {
    return undefined;
  }
  const due = dueOf(date, today);
  return due === "overdue" || due === "today" ? due : undefined;
};
