import { createContext, use, useState } from "react";

import { panic } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { useWrapsLines } from "@stll/ui/list";

import { ChoiceMenu } from "@/components/choice-menu";
import { TASK_SHOW, TASK_WHOSE } from "@/state/tasks";
import type { TaskShow, TaskWhose } from "@/state/tasks";

type TasksChoice = {
  readonly whose: TaskWhose;
  readonly show: TaskShow;
};

export type TasksViewState = TasksChoice & {
  readonly setWhose: (whose: TaskWhose) => void;
  readonly setShow: (show: TaskShow) => void;
};

const TasksViewContext = createContext<TasksViewState | null>(null);

/** Which tasks a list shows, which its own filter sets. */
export const useTasksFilter = (initial: TasksChoice): TasksViewState => {
  const [whose, setWhose] = useState(initial.whose);
  const [show, setShow] = useState(initial.show);
  return { setShow, setWhose, show, whose };
};

/**
 * The tasks tab's filter, kept above its list: the
 * person's own open tasks to begin with, as the tab always showed. It sits
 * above the tabs, so the choice holds on the way back to the list.
 */
export const TasksViewProvider = ({ children }: React.PropsWithChildren) => (
  <TasksViewContext value={useTasksFilter({ whose: "mine", show: "open" })}>
    {children}
  </TasksViewContext>
);

export const useTasksView = (): TasksViewState =>
  use(TasksViewContext) ??
  panic("useTasksView needs a TasksViewProvider above it");

/**
 * What a tasks list shows, in words beside its first heading: which tasks
 * (open, overdue, or every one, finished ones included) and whose (the
 * person's, everyone's they can see, or nobody's).
 */
export const TasksFilter = ({ view }: { view: TasksViewState }) => {
  const t = useTranslations("tasks");
  // The menus get their width late, so a line free to wrap would stack them
  // where they fit side by side.
  const wraps = useWrapsLines();
  return (
    <View
      className={`flex-row items-center gap-x-4 gap-y-2 ${wraps ? "flex-wrap" : ""}`}
    >
      <ChoiceMenu
        onChange={view.setShow}
        options={TASK_SHOW.map((show) => ({
          label: t(`show.${show}`),
          value: show,
        }))}
        title={t("showTitle")}
        value={view.show}
      />
      <ChoiceMenu
        onChange={view.setWhose}
        options={TASK_WHOSE.map((whose) => ({
          label: t(`whose.${whose}`),
          value: whose,
        }))}
        title={t("whoseTitle")}
        value={view.whose}
      />
    </View>
  );
};
