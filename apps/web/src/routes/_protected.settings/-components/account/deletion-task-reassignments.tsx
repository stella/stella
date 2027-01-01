import { useId } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Heading } from "@stll/ui/heading";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";

import { MEMBER_CHOICE, MemberCombobox } from "@/components/member-combobox";
import type { MemberOption } from "@/components/member-combobox";
import type { pendingDeletionTasksOptions } from "@/lib/account/queries";

type PendingTasks = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof pendingDeletionTasksOptions>["queryFn"]>
  >
>;
type PendingTask = PendingTasks["tasks"][number];
type PendingMember = PendingTasks["members"][number];

/** One matter's open tasks and the members who can take them over. */
export type DeletionTaskGroup = {
  workspaceId: string;
  workspaceName: string;
  tasks: PendingTask[];
  members: PendingMember[];
};

/** Task entity id to the member taking it over; null leaves it unassigned. */
type Reassignments = Record<string, string | null>;

// The deletion read names each candidate only; it carries no email or avatar.
const reassignmentOptions = (
  candidates: readonly PendingMember[],
): MemberOption[] =>
  candidates.map(({ userId, userName }) => ({
    userId,
    name: userName,
    email: null,
    image: null,
  }));

type DeletionTaskReassignmentsProps = {
  groups: readonly DeletionTaskGroup[];
  reassignments: Reassignments;
  onReassignmentsChange: Dispatch<SetStateAction<Reassignments>>;
};

/** Hands each open task of a deleted account to another matter member. */
export const DeletionTaskReassignments = ({
  groups,
  reassignments,
  onReassignmentsChange,
}: DeletionTaskReassignmentsProps) => {
  const t = useTranslations();
  const id = useId();
  // The bulk picker names a member once every task in the matter goes to them.
  const sharedReassignment = (tasks: readonly PendingTask[]): string | null => {
    const chosen = new Set(tasks.map((task) => reassignments[task.entityId]));
    const only = chosen.size === 1 ? [...chosen].at(0) : undefined;
    return only ?? null;
  };

  return (
    <div className="flex flex-col gap-6">
      {groups.map((group) => {
        const candidates = reassignmentOptions(group.members);
        const headingId = `${id}-${group.workspaceId}`;
        return (
          // Two matters may have tasks of the same name.
          <div
            aria-labelledby={headingId}
            className="flex flex-col gap-3"
            key={group.workspaceId}
            role="group"
          >
            <Heading id={headingId} level={3} tone="muted" variant="note">
              <BidiText as="span">{group.workspaceName}</BidiText>
            </Heading>
            {candidates.length > 0 && group.tasks.length > 1 && (
              <RecipientRow
                candidates={candidates}
                label={t("settings.account.deleteAccountTaskBulkReassign")}
                onValueChange={(userId) => {
                  if (userId === null) {
                    return;
                  }
                  onReassignmentsChange((prev) => ({
                    ...prev,
                    ...Object.fromEntries(
                      group.tasks.map((task) => [task.entityId, userId]),
                    ),
                  }));
                }}
                value={sharedReassignment(group.tasks)}
              >
                {t("settings.account.deleteAccountTaskBulkReassign")}
              </RecipientRow>
            )}
            {group.tasks.map((task) => (
              <RecipientRow
                candidates={candidates}
                key={task.assigneeId}
                label={task.taskName}
                onValueChange={(userId) => {
                  onReassignmentsChange((prev) => ({
                    ...prev,
                    [task.entityId]: userId,
                  }));
                }}
                value={reassignments[task.entityId] ?? null}
              >
                <TaskName name={task.taskName} />
                {task.role === "reviewer" && (
                  <span className="text-muted-foreground block text-xs">
                    {t("tasks.assigneeRoles.reviewer")}
                  </span>
                )}
              </RecipientRow>
            ))}
          </div>
        );
      })}
    </div>
  );
};

type RecipientRowProps = {
  candidates: readonly MemberOption[];
  children: ReactNode;
  /** What the picker is called when it is read out; a task may have no name. */
  label: string;
  onValueChange: (userId: string | null) => void;
  value: string | null;
};

/** What is handed over, and beside it (on a phone below it) to whom. */
const RecipientRow = ({
  candidates,
  children,
  label,
  onValueChange,
  value,
}: RecipientRowProps) => {
  const t = useTranslations();
  const { label: name } = useTaskDisplayName(label);
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1 text-sm wrap-anywhere">{children}</div>
      <div className="sm:w-56 sm:shrink-0">
        {candidates.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {t("settings.account.deleteAccountTaskReassignNone")}
          </p>
        ) : (
          <MemberCombobox
            choice={{ type: MEMBER_CHOICE.member }}
            label={name}
            members={candidates}
            onValueChange={onValueChange}
            placeholder={t(
              "settings.account.deleteAccountTaskReassignPlaceholder",
            )}
            value={value}
          />
        )}
      </div>
    </div>
  );
};
