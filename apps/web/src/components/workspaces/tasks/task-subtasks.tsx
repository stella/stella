import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { CheckCircle2Icon, CircleIcon } from "@stll/ui/icons";
import { TaskName } from "@stll/ui/task-name";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";

import { isTaskStatus } from "./task-detail-constants";
import type { TaskStatus } from "./task-detail-constants";

// -- Subtasks section --

export const SubtasksSection = ({
  subtasks,
  onToggle,
}: SubtasksSectionProps) => {
  const t = useTranslations("tasks");
  const format = useFormatter();

  if (subtasks.length === 0) {
    return null;
  }

  return (
    <div className="border-t px-4 py-3">
      <Heading className="mb-2" level={3} tone="muted" variant="note">
        {t("subtasks")} ({format.number(subtasks.length)})
      </Heading>
      <div className="space-y-1">
        {subtasks.map((sub) => (
          <SubtaskRow
            key={sub.id}
            name={sub.name}
            onToggle={() => onToggle(sub.id, sub.status)}
            status={isTaskStatus(sub.status) ? sub.status : null}
          />
        ))}
      </div>
    </div>
  );
};

type Subtask = {
  id: string;
  name: string | null;
  status: string | null;
};

type SubtasksSectionProps = {
  subtasks: Subtask[];
  onToggle: (subtaskId: string, currentStatus: string | null) => void;
};

// -- Subtask row --

const SubtaskRow = ({
  name,
  status,
  onToggle,
}: {
  name: string | null;
  status: TaskStatus | null;
  onToggle: () => void;
}) => {
  const isDone = status === "done";
  return (
    <Button className="block w-full" onClick={onToggle} variant="plain">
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
