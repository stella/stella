import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { PlusIcon, XIcon } from "@stll/ui/icons";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DatePickerPopover as DatePickerPopoverBase } from "@/components/date-picker-popover";
import type { DatePickerPopoverProps as DatePickerPopoverBaseProps } from "@/components/date-picker-popover";
import { MEMBER_CHOICE, MemberCombobox } from "@/components/member-combobox";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { UserIdentity } from "@/components/user-avatar";
import {
  PRIORITY_COLORS,
  PRIORITY_ICONS,
  STATUS_COLORS,
  STATUS_ICONS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  WORK_TYPES,
} from "@/components/workspaces/tasks/task-detail-constants";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  useAddTaskAssignee,
  useRemoveTaskAssignee,
} from "@/lib/workspaces/mutations/tasks";
import { taskPeopleOptions } from "@/lib/workspaces/queries/task-comments";

import type {
  TaskPriority,
  TaskStatus,
  WorkType,
} from "./task-detail-constants";

// -- Layout helper --

export const MetadataRow = ({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) => (
  <div className="flex min-h-8 items-center gap-2">
    <span className="text-muted-foreground w-16 shrink-0 text-sm wrap-break-word">
      {label}
    </span>
    <div className="min-w-0 flex-1">{children}</div>
  </div>
);

// -- Icon helpers --

const StatusIcon = ({ status }: { status: TaskStatus }) => {
  const Icon = STATUS_ICONS[status];
  return <Icon className={cn("size-3.5", STATUS_COLORS[status])} />;
};

const PriorityIcon = ({ priority }: { priority: TaskPriority }) => {
  const Icon = PRIORITY_ICONS[priority];
  return <Icon className={cn("size-3.5", PRIORITY_COLORS[priority])} />;
};

// -- Status select --

type StatusSelectProps = {
  disabled?: boolean;
  value: TaskStatus;
  onChange: (value: TaskStatus | null) => void;
};

export const StatusSelect = ({
  value,
  onChange,
  disabled = false,
}: StatusSelectProps) => {
  const t = useTranslations("tasks");
  return (
    <Select disabled={disabled} onValueChange={onChange} value={value}>
      <SelectTrigger
        aria-label={t("status")}
        align="start"
        className="w-fit min-w-0 gap-1.5"
        size="sm"
      >
        <StatusIcon status={value} />
        <TruncatedText>{t(`statusValues.${value}`)}</TruncatedText>
      </SelectTrigger>
      <SelectPopup>
        {TASK_STATUSES.map((s) => (
          <SelectItem key={s} value={s}>
            <span className="flex items-center gap-2">
              <StatusIcon status={s} />
              {t(`statusValues.${s}`)}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

// -- Priority select --

type PrioritySelectProps = {
  disabled?: boolean;
  value: TaskPriority;
  onChange: (value: TaskPriority | null) => void;
};

export const PrioritySelect = ({
  value,
  onChange,
  disabled = false,
}: PrioritySelectProps) => {
  const t = useTranslations("tasks");
  return (
    <Select disabled={disabled} onValueChange={onChange} value={value}>
      <SelectTrigger
        aria-label={t("priority")}
        align="start"
        className="w-fit min-w-0 gap-1.5"
        size="sm"
      >
        <PriorityIcon priority={value} />
        <TruncatedText>{t(`priorityValues.${value}`)}</TruncatedText>
      </SelectTrigger>
      <SelectPopup>
        {TASK_PRIORITIES.map((p) => (
          <SelectItem key={p} value={p}>
            <span className="flex items-center gap-2">
              <PriorityIcon priority={p} />
              {t(`priorityValues.${p}`)}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

// -- Work type select --

type WorkTypeSelectProps = {
  value: WorkType;
  onChange: (value: WorkType | null) => void;
};

export const WorkTypeSelect = ({ value, onChange }: WorkTypeSelectProps) => {
  const t = useTranslations("tasks");
  const tCommon = useTranslations("common");

  return (
    <Select onValueChange={onChange} value={value}>
      <SelectTrigger
        aria-label={tCommon("type")}
        align="start"
        className="h-7 min-h-7 min-w-0 gap-1 border-none bg-transparent px-1.5 shadow-none"
        size="sm"
      >
        <TruncatedText>{t(`workTypeValues.${value}`)}</TruncatedText>
      </SelectTrigger>
      <SelectPopup>
        {WORK_TYPES.map((type) => (
          <SelectItem key={type} value={type}>
            {t(`workTypeValues.${type}`)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

// -- Date picker --

type DatePickerPopoverProps = Omit<
  Extract<DatePickerPopoverBaseProps, { variant: "field" }>,
  "locale" | "clearLabel" | "todayLabel" | "overdueLabel"
>;

const hasDeletedAccount = (deletedAt: string | null | undefined): boolean =>
  deletedAt !== null && deletedAt !== undefined;

export const DatePickerPopover = (props: DatePickerPopoverProps) => {
  const t = useTranslations("tasks");
  const tCommon = useTranslations("common");
  const locale = useFormattingLocale();

  return (
    <DatePickerPopoverBase
      {...props}
      clearLabel={tCommon("clearDate")}
      locale={locale}
      overdueLabel={t("overdue")}
      // The props type omits all four labels so this wrapper owns them, but
      // `todayLabel` was never supplied: the base fell back to its own
      // Intl-derived string while its siblings came from the catalogue. An
      // omit also only rejects a literal attribute — a props object typed
      // wider stays assignable and carries a label through the spread — so
      // every pinned label sits after it.
      todayLabel={tCommon("today")}
    />
  );
};

/** Everyone who can open the matter: whom its tasks can go to. */
const useTaskPeople = ({
  enabled,
  workspaceId,
}: {
  enabled: boolean;
  workspaceId: string;
}) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery({
      ...taskPeopleOptions({
        viewer: { organizationId: activeOrganizationId, userId },
        workspaceId,
      }),
      enabled,
    }),
  );
  useQueryViewError(view, "TaskPeople:query");
  return view;
};

// -- Accountable owner picker --

type OwnerPickerProps = {
  workspaceId: string;
  owner: {
    id: string;
    name: string | null;
    image: string | null;
  } | null;
  reason: string;
  disabled?: boolean;
  onChange: (userId: string) => void;
};

export const OwnerPicker = ({
  workspaceId,
  owner,
  reason,
  disabled,
  onChange,
}: OwnerPickerProps) => {
  const t = useTranslations("tasks");
  const tCommon = useTranslations("common");
  const peopleView = useTaskPeople({ enabled: true, workspaceId });
  const people = peopleView.type === "items" ? peopleView.items.people : [];
  // A handover needs its reason first; a task without an owner takes one
  // without.
  const awaitingReason = owner !== null && reason.trim().length === 0;
  // An owner whose account is gone or who cannot open the matter any more is
  // not offered, but the field still names them until someone takes over.
  const ownerFallback =
    owner !== null && !people.some((person) => person.userId === owner.id)
      ? {
          userId: owner.id,
          name: owner.name ?? t("deletedAccount"),
          email: null,
          image: owner.image,
        }
      : null;

  return (
    <div className="flex w-full flex-col gap-1">
      <QueryViewFeedback message={t("peopleLoadFailed")} view={peopleView} />
      <MemberCombobox
        choice={{ type: MEMBER_CHOICE.member }}
        disabled={disabled === true || awaitingReason}
        label={t("owner")}
        members={people}
        onValueChange={(userId) => {
          if (userId === null || userId === owner?.id) {
            return;
          }
          onChange(userId);
        }}
        placeholder={tCommon("unassigned")}
        selectedFallback={ownerFallback}
        value={owner?.id ?? null}
      />
    </div>
  );
};

// -- Assignee picker --

type AssigneePickerProps = {
  readOnly?: boolean;
  workspaceId: string;
  taskId: string;
  assignees: {
    user: {
      id: string;
      name: string | null;
      image: string | null;
      deletedAt?: string | null;
    };
  }[];
};

export const AssigneePicker = ({
  readOnly = false,
  workspaceId,
  taskId,
  assignees,
}: AssigneePickerProps) => {
  const t = useTranslations("tasks");
  const tCommon = useTranslations("common");
  const [addOpen, setAddOpen] = useState(false);
  const canAssign = usePermissions({ entity: ["update"] }) && !readOnly;
  const peopleView = useTaskPeople({ enabled: canAssign, workspaceId });

  const assignedIds = new Set(assignees.map((a) => a.user.id));

  const addAssignee = useAddTaskAssignee(workspaceId);
  const removeAssignee = useRemoveTaskAssignee(workspaceId);

  const people = peopleView.type === "items" ? peopleView.items.people : null;
  const assignable =
    people === null
      ? []
      : people.filter((person) => !assignedIds.has(person.userId));
  const peopleIds =
    people === null ? null : new Set(people.map((person) => person.userId));
  // Someone who lost access keeps the task until it is given to another; it is
  // said only once the list of people has loaded.
  const formerNote = (user: (typeof assignees)[number]["user"]) => {
    if (hasDeletedAccount(user.deletedAt)) {
      return t("deletedAccount");
    }
    return peopleIds === null || peopleIds.has(user.id) ? null : t("noAccess");
  };

  return (
    <div className="flex flex-wrap items-center gap-1">
      {canAssign && (
        <QueryViewFeedback message={t("peopleLoadFailed")} view={peopleView} />
      )}
      {assignees.map((a) => {
        const note = formerNote(a.user);
        return (
          <div
            className="group/assignee flex max-w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 pe-1.5"
            key={a.user.id}
          >
            <UserIdentity
              avatarClassName="size-4 text-3xs"
              className="flex-1 gap-1.5"
              deleted={note !== null}
              image={a.user.image}
              name={a.user.name?.trim() || tCommon("unknownUser")}
              nameClassName="text-sm font-normal"
            />
            {note === null ? null : (
              <span className="bg-muted text-muted-foreground text-3xs rounded-sm py-0.5 pe-1.5">
                {note}
              </span>
            )}
            {canAssign && (
              <Button
                aria-label={tCommon("remove")}
                className="size-5 opacity-0 transition-opacity group-hover/assignee:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
                disabled={removeAssignee.isPending}
                disabledReason={tCommon("removing")}
                onClick={() =>
                  removeAssignee.mutate({ taskId, userId: a.user.id })
                }
                size="icon-xs"
                variant="ghost"
              >
                <XIcon className="size-3" />
              </Button>
            )}
          </div>
        );
      })}
      {canAssign && assignable.length > 0 && (
        <Popover onOpenChange={setAddOpen} open={addOpen}>
          <PopoverTrigger render={<Button variant="plain" />}>
            <span className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-7 items-center gap-1.5 rounded-md pe-1.5 text-sm">
              <PlusIcon className="size-3.5" />
              <span className={cn(assignees.length > 0 && "sr-only")}>
                {t("addAssignee")}
              </span>
            </span>
          </PopoverTrigger>
          <PopoverPopup padding="sm" side="bottom">
            <div className="w-72">
              <MemberCombobox
                autoFocus
                choice={{ type: MEMBER_CHOICE.member }}
                label={t("addAssignee")}
                members={assignable}
                onValueChange={(userId) => {
                  if (userId === null) {
                    return;
                  }
                  addAssignee.mutate({ taskId, userId });
                  setAddOpen(false);
                }}
                placeholder={tCommon("searchMembers")}
                value={null}
              />
            </div>
          </PopoverPopup>
        </Popover>
      )}
      {assignees.length === 0 && (!canAssign || assignable.length === 0) && (
        <span className="text-muted-foreground pe-1.5 text-sm">
          {t("noAssignees")}
        </span>
      )}
    </div>
  );
};
