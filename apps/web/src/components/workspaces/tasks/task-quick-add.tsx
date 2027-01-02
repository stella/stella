import { useId, useState } from "react";
import type { ReactNode } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { CircleIcon, XIcon } from "@stll/ui/icons";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { KanbanCardShell } from "@stll/ui/kanban";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { detached } from "@/lib/detached";
import { createUuid } from "@/lib/uuid";

type TypedTask = {
  id: string;
  name: string;
  status: "saving" | "failed";
};

export type TypedTaskInput = { draftId: string; name: string };

export type CreateTypedTask = (task: TypedTaskInput) => Promise<unknown>;

/**
 * Tasks typed straight into a list. Each typed line shows at once and stays
 * until the list holds the saved task; a refused one keeps its words.
 * `create` rejects when the task was not saved, after telling the person.
 */
export const useTaskQuickAdd = (create: CreateTypedTask) => {
  const [isOpen, setIsOpen] = useState(false);
  const [typed, setTyped] = useState<readonly TypedTask[]>([]);

  const triggerId = useId();

  const discard = (id: string) =>
    setTyped((current) => current.filter((task) => task.id !== id));
  const mark = (id: string, status: TypedTask["status"]) =>
    setTyped((current) =>
      current.map((task) => (task.id === id ? { ...task, status } : task)),
    );
  const send = async ({ id, name }: Pick<TypedTask, "id" | "name">) => {
    const saved = await Result.tryPromise(
      async () => await create({ draftId: id, name }),
    );
    if (Result.isError(saved)) {
      mark(id, "failed");
      return;
    }
    discard(id);
  };

  return {
    isOpen,
    isShown: isOpen || typed.length > 0,
    typed,
    open: () => setIsOpen(true),
    close: () => setIsOpen(false),
    /** The id of the button that opens the field. */
    triggerId,
    /** Closed from the keyboard, so the keyboard goes on from that button. */
    leave: () => {
      setIsOpen(false);
      document.querySelector<HTMLElement>(`#${CSS.escape(triggerId)}`)?.focus();
    },
    add: (name: string) => {
      const task = { id: createUuid(), name, status: "saving" } as const;
      setTyped((current) => [...current, task]);
      detached(send(task), "task-quick-add.create");
    },
    retry: (task: TypedTask) => {
      mark(task.id, "saving");
      detached(send(task), "task-quick-add.retry");
    },
    discard,
  };
};

type TaskQuickAddProps = {
  quickAdd: ReturnType<typeof useTaskQuickAdd>;
  /** Names the field: "New task", "Add subtask". */
  label: string;
  /** Cards on a board, compact rows in a panel, full rows in a page's list. */
  layout: "card" | "row" | "listItem";
  className?: string | undefined;
};

/** The lines being saved, then the field for the next one. */
export const TaskQuickAdd = ({
  quickAdd,
  label,
  layout,
  className,
}: TaskQuickAddProps) => {
  const t = useTranslations("common");
  if (!quickAdd.isShown) {
    return null;
  }
  const Tag = layout === "listItem" ? "li" : "div";
  return (
    <Tag
      className={cn("flex min-w-0 flex-col gap-2", className)}
      data-slot="task-quick-add"
    >
      {quickAdd.typed.map((task) => (
        <QuickAddLine key={task.id} layout={layout}>
          <TruncatedText
            className={cn(
              "min-w-0 flex-1",
              task.status === "saving" && "text-muted-foreground",
            )}
          >
            {task.name}
          </TruncatedText>
          {task.status === "failed" && (
            <>
              <Button
                onClick={() => quickAdd.retry(task)}
                size="xs"
                variant="ghost"
              >
                {t("retry")}
              </Button>
              <Button
                aria-label={t("cancel")}
                onClick={() => quickAdd.discard(task.id)}
                size="icon-xs"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </>
          )}
        </QuickAddLine>
      ))}
      {quickAdd.isOpen && (
        <QuickAddLine layout={layout}>
          <QuickAddField
            label={label}
            onAdd={quickAdd.add}
            onClose={quickAdd.close}
            onLeave={quickAdd.leave}
          />
        </QuickAddLine>
      )}
    </Tag>
  );
};

/** Each lines its circle and words up with the saved tasks around it. */
const LINE_CLASS = {
  card: "gap-1.5",
  row: "gap-2 px-1 py-0.5",
  listItem: "gap-5 px-6 py-3",
} as const satisfies Record<TaskQuickAddProps["layout"], string>;

const QuickAddLine = ({
  children,
  layout,
}: {
  children: ReactNode;
  layout: TaskQuickAddProps["layout"];
}) => {
  const line = (
    <div
      className={cn(
        "flex min-w-0 items-center text-sm leading-snug font-medium",
        LINE_CLASS[layout],
      )}
    >
      <CircleIcon className="text-muted-foreground size-4 shrink-0" />
      {children}
    </div>
  );
  return layout === "card" ? <KanbanCardShell>{line}</KanbanCardShell> : line;
};

/** Enter saves and starts the next line; leaving saves; Escape discards. */
const QuickAddField = ({
  label,
  onAdd,
  onClose,
  onLeave,
}: {
  label: string;
  onAdd: (name: string) => void;
  onClose: () => void;
  onLeave: () => void;
}) => {
  const [name, setName] = useState("");
  const [line, setLine] = useState(0);
  const typed = name.trim();
  return (
    <InlineRenameInput
      aria-label={label}
      className="min-w-0 flex-1"
      fill
      // Each line is a field of its own, which takes the caret as it appears.
      key={line}
      maxLength={ENTITY_NAME_MAX_LENGTH}
      onBlur={() => {
        if (typed !== "") {
          onAdd(typed);
        }
        onClose();
      }}
      onCancel={onLeave}
      onCommit={() => {
        if (typed === "") {
          onLeave();
          return;
        }
        onAdd(typed);
        setName("");
        setLine((current) => current + 1);
      }}
      onValueChange={setName}
      placeholder={label}
      value={name}
    />
  );
};
