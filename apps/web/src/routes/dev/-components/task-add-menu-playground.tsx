import { useTranslations } from "use-intl";

import {
  TaskActionRow,
  TaskAddMenuView,
  TaskFacts,
} from "@/components/workspaces/tasks/task-add-menu";
import { MetadataRow } from "@/components/workspaces/tasks/task-metadata";

const finish = () => undefined;

export const TaskAddMenuPlayground = () => {
  const t = useTranslations();
  return (
    <section
      className="mx-auto w-full max-w-sm pt-24"
      data-playground-section="task-add-menu"
    >
      <TaskFacts>
        <div data-slot="task-fact">
          <MetadataRow label={t("inbox.evidence.dueAt")}>
            {t("common.today")}
          </MetadataRow>
        </div>
      </TaskFacts>
      {[0, 2].map((count) => (
        <TaskActionRow
          key={count}
          subtasks={count}
          links={count}
          section={null}
          toggle={finish}
        >
          <TaskAddMenuView
            pending={false}
            onCreate={finish}
            onPickLink={finish}
          />
        </TaskActionRow>
      ))}
    </section>
  );
};
