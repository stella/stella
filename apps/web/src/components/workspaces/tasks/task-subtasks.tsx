import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { CheckCircle2Icon, CircleIcon } from "@stll/ui/icons";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

import { isTaskStatus } from "./task-detail-constants";
import type { TaskStatus } from "./task-detail-constants";

// -- Subtasks section --

export const SubtasksSection = ({
  workspaceId,
  subtasks,
  editable,
  onToggle,
}: SubtasksSectionProps) => {
  const t = useTranslations("common");
  const openTask = useInspectorTabsStore((state) => state.openTask);
  if (subtasks.length === 0) {
    return null;
  }

  return (
    <div className="border-t px-4 py-3">
      <div className="space-y-1">
        {subtasks.map((sub) => (
          <div className="flex items-center gap-1" key={sub.id}>
            <SubtaskRow
              disabled={!editable || sub.readOnly}
              name={sub.name}
              onToggle={() => onToggle(sub.id, sub.status)}
              status={isTaskStatus(sub.status) ? sub.status : null}
            />
            {editable && !sub.readOnly && !sub.name?.trim() && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  openTask({ workspaceId, taskId: sub.id, isNew: true })
                }
              >
                {t("rename")}
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

type Subtask = {
  id: string;
  readOnly: boolean;
  name: string | null;
  status: string | null;
};

type SubtasksSectionProps = {
  workspaceId: string;
  subtasks: Subtask[];
  editable: boolean;
  onToggle: (subtaskId: string, currentStatus: string | null) => void;
};

// -- Subtask row --

const SubtaskRow = ({
  name,
  disabled,
  status,
  onToggle,
}: {
  name: string | null;
  status: TaskStatus | null;
  disabled: boolean;
  onToggle: () => void;
}) => {
  const t = useTranslations("tasks");
  const isDone = status === "done";
  return (
    <Button
      disabled={disabled}
      disabledReason={t("noAccess")}
      className="block min-w-0 flex-1"
      onClick={onToggle}
      variant="plain"
    >
      <span className="hover:bg-muted/50 flex w-full items-center gap-2 rounded-sm px-1 py-0.5 text-sm">
        {isDone ? (
          <CheckCircle2Icon className="text-success size-3.5" />
        ) : (
          <CircleIcon className="text-muted-foreground size-3.5" />
        )}
        <TruncatedText
          className={cn(isDone && "text-muted-foreground line-through")}
        >
          <TaskName name={name} />
        </TruncatedText>
      </span>
    </Button>
  );
};
