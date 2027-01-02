import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { MetadataRow } from "@/components/inspector/metadata-section";
import type { taskDetailOptions } from "@/lib/workspaces/queries/tasks";

type TaskDetail = Awaited<
  ReturnType<NonNullable<ReturnType<typeof taskDetailOptions>["queryFn"]>>
>;

/** What a subtask belongs to; a task of its own shows nothing. */
export const ParentTaskRow = ({
  task: { parent, parentReference },
  workspaceId,
}: {
  task: Pick<TaskDetail, "parent" | "parentReference">;
  workspaceId: string;
}) => {
  const t = useTranslations("tasks");
  const openTask = useInspectorTabsStore((state) => state.openTask);
  if (parent?.kind === "task") {
    return (
      <MetadataRow as="div" label={t("parentTask")}>
        <Button
          className="flex max-w-full min-w-0 items-baseline justify-start"
          onClick={() =>
            openTask({
              workspaceId,
              taskId: parent.id,
              label: parent.name,
            })
          }
          variant="plain"
        >
          <TruncatedText className="text-sm hover:underline">
            <TaskName name={parent.name} />
          </TruncatedText>
        </Button>
      </MetadataRow>
    );
  }
  if (parentReference?.type === "unavailable") {
    return (
      <MetadataRow as="div" label={t("parentTask")}>
        <span className="text-muted-foreground text-sm">{t("noAccess")}</span>
      </MetadataRow>
    );
  }
  return null;
};
