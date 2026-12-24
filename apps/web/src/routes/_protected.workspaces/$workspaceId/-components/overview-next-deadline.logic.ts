type DatedTask = { dueDate: string | null };

export type NextDeadline<TTask> =
  | { type: "none" }
  | { dueDate: string; task: TTask; type: "overdue" | "upcoming" };

/**
 * The agenda arrives ordered with the oldest deadline first and undated tasks
 * last, so a deadline already missed is the one the card leads with. `isPast`
 * judges the date on the organization's calendar.
 */
export const resolveNextDeadline = <TTask extends DatedTask>(
  tasks: readonly TTask[],
  isPast: (date: string) => boolean,
): NextDeadline<TTask> => {
  for (const task of tasks) {
    if (task.dueDate !== null) {
      return {
        dueDate: task.dueDate,
        task,
        type: isPast(task.dueDate) ? "overdue" : "upcoming",
      };
    }
  }
  return { type: "none" };
};
