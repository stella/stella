import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { CheckCircle2Icon, CircleIcon } from "@stll/ui/icons";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";

import { isTaskStatus } from "./task-detail-constants";
import type { TaskStatus } from "./task-detail-constants";
import { TaskQuickAdd } from "./task-quick-add";
import type { useTaskQuickAdd } from "./task-quick-add";

// -- Subtasks section --

export const SubtasksSection = ({
  workspaceId,
  subtasks,
  editable,
  onToggle,
  quickAdd,
}: SubtasksSectionProps) => {
  const t = useTranslations("tasks");
  const openTask = useInspectorTabsStore((state) => state.openTask);
  if (subtasks.length === 0 && !quickAdd.isShown) {
    return null;
  }

  return (
    <div className="border-t px-4 py-3">
      <div className="space-y-1">
        {subtasks.map((sub) => (
          <SubtaskRow
            disabled={!editable || sub.readOnly}
            key={sub.id}
            name={sub.name}
            onOpen={() => openTask({ workspaceId, taskId: sub.id })}
            onToggle={() => onToggle(sub.id, sub.status)}
            status={isTaskStatus(sub.status) ? sub.status : null}
          />
        ))}
        <TaskQuickAdd
          label={t("addSubtask")}
          layout="row"
          quickAdd={quickAdd}
        />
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
  quickAdd: ReturnType<typeof useTaskQuickAdd>;
};

// -- Subtask row: the circle marks it done, the name opens it --

const SubtaskRow = ({
  name,
  disabled,
  status,
  onOpen,
  onToggle,
}: {
  name: string | null;
  status: TaskStatus | null;
  disabled: boolean;
  onOpen: () => void;
  onToggle: () => void;
}) => {
  const t = useTranslations("tasks");
  const isDone = status === "done";
  return (
    <div className="hover:bg-muted-subtle flex items-center gap-1 rounded-sm text-sm">
      <Button
        aria-label={t("markDone")}
        aria-pressed={isDone}
        disabled={disabled}
        disabledReason={t("noAccess")}
        onClick={onToggle}
        size="icon-xs"
        variant="ghost"
      >
        {isDone ? (
          <CheckCircle2Icon className="text-success size-3.5" />
        ) : (
          <CircleIcon className="text-muted-foreground size-3.5" />
        )}
      </Button>
      <Button
        className="min-w-0 flex-1 justify-start"
        onClick={onOpen}
        variant="plain"
      >
        <TruncatedText
          className={cn(isDone && "text-muted-foreground line-through")}
        >
          <TaskName name={name} />
        </TruncatedText>
      </Button>
    </div>
  );
};
