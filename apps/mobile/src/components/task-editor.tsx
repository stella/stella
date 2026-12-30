import type { Dispatch, SetStateAction } from "react";
import {
  startTransition,
  Suspense,
  use,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from "react";

import { panic, Result } from "better-result";
import { Stack, useRouter } from "expo-router";
import { ActionSheetIOS, Alert, Platform, View } from "react-native";
import { useFormatter, useTimeZone, useTranslations } from "use-intl";

import {
  ENTITY_PRIORITIES,
  isEntityPriority,
  isTaskStatus,
  TASK_STATUS,
  TASK_STATUSES,
} from "@stll/api-contract/entity-options";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Separator } from "@stll/ui/separator";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import { Text, textFontFamily } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { DetailFieldRow } from "@/components/detail-field-row";
import { BackIcon } from "@/components/direction-icons";
import { DueDatePicker } from "@/components/due-date-picker";
import { MatterName } from "@/components/matter-name";
import { SectionTitle } from "@/components/matter-team";
import { MatterTile } from "@/components/matter-tile";
import { PickerCard, PickerRow } from "@/components/picker-row";
import { RoleFailureNotice, useCan } from "@/components/role";
import { TaskAssignees } from "@/components/task-assignees";
import { TaskComments } from "@/components/task-comments";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleIcon,
  EllipsisIcon,
  FlagIcon,
  LinkIcon,
} from "@/icons.gen";
import type { LucideIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import { pickerDate } from "@/state/picked-day";
import type { TaskDraft } from "@/state/task-edit";
import {
  applyTaskChange,
  settleTaskEdit,
  taskDraft,
  taskDraftOver,
  taskDueControl,
  taskDueEmphasis,
  taskNameChange,
} from "@/state/task-edit";
import {
  createTaskWriter,
  dayAt,
  deleteTask,
  isTaskClosed,
  isTaskOutdated,
  readTask,
  taskLinks,
  taskVersion,
} from "@/state/tasks";
import type { TaskChange, TaskDetail, TaskWriter } from "@/state/tasks";
import { useUiColors } from "@/theme";

type TaskProps = {
  /** The comment to open the task at. */
  readonly commentId: string | undefined;
  readonly matterId: string;
  /** That comment is laid out. */
  readonly onCommentShown: (row: React.ComponentRef<typeof View>) => void;
  /** Close the sheet when leaving or after deletion. */
  readonly fallbackHeader?: React.ReactNode;
  readonly inline: boolean;
  readonly transition: ReturnType<typeof useTransition>;
  readonly onClose: () => void;
  readonly source: AccessTokenSource;
  readonly taskId: string;
};

/**
 * A task as the web's task panel keeps it: its name, status, priority and
 * due date, who works on it, its subtasks and linked items, and deleting
 * it. Picker changes roll back on failure. A typed name stays available
 * to correct or retry until saved. A role that cannot
 * edit tasks, or a task synced from an outside calendar, shows read-only.
 */
export const TaskEditor = (props: TaskProps) => {
  const { end } = useSession();
  const { matterId, source, taskId } = props;
  // The draft belongs to this sheet, above the task's loading boundary.
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const read = async (): Promise<Result<ReadTask, ApiError>> => {
    const result = await readTask({ fetch, matterId, source, taskId });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return result.map((task) => {
      const writerOf = (of: TaskDetail | TaskDetail["children"][number]) =>
        createTaskWriter({
          fetch,
          matterId,
          source,
          taskId: of.id,
          version: taskVersion(of),
        });
      return {
        children: new Map(
          task.children.map((child) => [child.id, writerOf(child)]),
        ),
        task,
        writer: writerOf(task),
      };
    });
  };
  const [load, setLoad] = useState(read);
  // The task changed elsewhere: it is read again. A name being typed stays,
  // to be saved over the one read or corrected.
  const readingAgain = useRef(false);
  const readAgain = () => {
    // Two changes refused together ask for one read.
    if (readingAgain.current) {
      return;
    }
    readingAgain.current = true;
    const again = read();
    startTransition(async () => {
      const result = await again;
      readingAgain.current = false;
      // Unread, the task stays as shown; the refusal is on the screen already.
      if (Result.isError(result)) {
        return;
      }
      startTransition(() => {
        setLoad(again);
        setDraft((current) =>
          taskDraftOver(current, taskValuesOf(result.value.task)),
        );
      });
    });
  };

  return (
    <Suspense
      fallback={
        <>
          {props.fallbackHeader}
          <Loader />
        </>
      }
    >
      <LoadedTask
        load={load}
        draft={draft}
        onOutdated={readAgain}
        setDraft={setDraft}
        {...props}
      />
    </Suspense>
  );
};

/** A task as read, with what saves changes to it and to its subtasks. */
type ReadTask = {
  readonly children: ReadonlyMap<string, TaskWriter>;
  readonly task: TaskDetail;
  readonly writer: TaskWriter;
};

const taskValuesOf = (task: TaskDetail): TaskDraft["saved"] => ({
  name: task.name ?? "",
  status: task.status ?? TASK_STATUS.OPEN,
  priority: task.priority ?? "none",
  dueDate: task.dueDate ?? null,
});

type DraftProps = {
  draft: TaskDraft | null;
  /** A change was refused because the task changed elsewhere. */
  onOutdated: () => void;
  setDraft: Dispatch<SetStateAction<TaskDraft | null>>;
};

const LoadedTask = ({
  load,
  ...props
}: TaskProps &
  DraftProps & { readonly load: Promise<Result<ReadTask, ApiError>> }) => {
  const t = useTranslations("tasks");
  const loaded = use(load);
  if (Result.isError(loaded)) {
    return loaded.error._tag === "SignedOutError" ? null : (
      <>
        {props.fallbackHeader}
        <Text variant="caption">{t("loadOneFailed")}</Text>
      </>
    );
  }
  return <TaskFields read={loaded.value} {...props} />;
};

const TaskFields = ({
  commentId,
  onCommentShown,
  draft: stored,
  setDraft,
  matterId,
  inline,
  transition,
  onClose,
  onOutdated,
  read: { children, task, writer },
  source,
  taskId,
}: TaskProps & DraftProps & { readonly read: ReadTask }) => {
  const t = useTranslations("tasks");
  const matter = useTranslations("matter");
  const router = useRouter();
  const { end } = useSession();
  const changed = useChanged();
  const editable = useCan({ entity: ["update"] }) && task.readOnly !== true;
  const deletable = useCan({ entity: ["delete"] }) && task.readOnly !== true;
  const draft = stored ?? taskDraft(taskValuesOf(task));
  const [values, show] = useOptimistic(draft.saved, applyTaskChange);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [saving, startSaving] = transition;
  const displayName = useTaskDisplayName(values.name);
  const placeholder = useTaskDisplayName("");
  const savingName = useRef(false);
  const { issue } = draft.name;
  const nameFailure = () => {
    switch (issue) {
      case null:
        return null;
      case "renamed":
      case "unsaved":
        return { kind: "failed", detail: undefined } as const;
      default:
        return writeFailure(issue);
    }
  };
  const notice = nameFailure();
  const priorityName = isEntityPriority(values.priority)
    ? t(`priority.${values.priority}`)
    : values.priority;

  const save = (change: TaskChange, name?: TaskDraft["name"]) => {
    const submitted = name ?? draft.name;
    startSaving(async () => {
      setFailure(null);
      show(change);
      const saved = await writer.save(change);
      if (change.type === "name") {
        savingName.current = false;
      }
      startSaving(() => {
        setDraft((current) =>
          settleTaskEdit(current ?? draft, { change, submitted, saved }),
        );
        if (Result.isOk(saved)) {
          changed("tasks");
        } else if (saved.error._tag === "SignedOutError") {
          end(source);
        } else {
          if (change.type !== "name") {
            setFailure(writeFailure(saved.error));
          }
          if (isTaskOutdated(saved.error)) {
            onOutdated();
          }
        }
      });
    });
  };

  const saveName = (text: string) => {
    // Blur and a press on Retry can arrive before the transition renders.
    if (!editable) {
      return;
    }
    if (savingName.current) {
      setDraft((current) => {
        const latest = current ?? draft;
        return latest.name.text === text
          ? latest
          : {
              ...latest,
              name: { text, issue: "unsaved" },
            };
      });
      return;
    }
    const change = taskNameChange({ saved: draft.saved.name, text });
    const submitted = {
      text: change === null ? draft.saved.name : text,
      issue: null,
    };
    setDraft((current) => ({ ...(current ?? draft), name: submitted }));
    if (change !== null) {
      savingName.current = true;
      save(change, submitted);
    }
  };

  const remove = (onFailure?: () => void) => {
    Alert.alert(
      t("deleteTitle"),
      t("deleteMessage", { name: displayName.label }),
      [
        { style: "cancel", text: t("cancel") },
        {
          onPress: () => {
            startSaving(async () => {
              setFailure(null);
              const deleted = await deleteTask({
                fetch,
                matterId,
                source,
                taskId,
              });
              if (Result.isOk(deleted)) {
                changed("tasks");
                onClose();
                return;
              }
              if (deleted.error._tag === "SignedOutError") {
                end(source);
                return;
              }
              onFailure?.();
              setFailure(writeFailure(deleted.error));
            });
          },
          style: "destructive",
          text: t("delete"),
        },
      ],
    );
  };

  return (
    <View className="gap-3 pb-4">
      <TaskHeader
        inline={inline}
        saving={saving}
        deletable={deletable}
        onClose={onClose}
        remove={remove}
      />
      <RoleFailureNotice />
      <Input
        accessibilityLabel={t("name")}
        className="min-h-11 text-2xl"
        disabled={!editable || saving}
        multiline
        onChangeText={(text) => {
          setDraft((current) => ({
            ...(current ?? draft),
            name: { text, issue: null },
          }));
        }}
        onEndEditing={({ nativeEvent }) => {
          saveName(nativeEvent.text);
        }}
        placeholder={placeholder.label}
        returnKeyType="done"
        scrollEnabled={false}
        style={{ fontFamily: textFontFamily("title") }}
        textAlignVertical="top"
        unstyled
        submitBehavior="blurAndSubmit"
        value={draft.name.text}
      />
      {issue !== null ? (
        <View className="gap-2">
          <WriteFailureNotice
            failure={notice}
            message={
              issue === "renamed"
                ? t("renamedMeanwhile", {
                    name: draft.saved.name || placeholder.label,
                  })
                : t("saveFailed")
            }
          />
          {editable && notice?.kind === "failed" ? (
            <Button
              disabled={saving}
              onPress={() => {
                saveName(draft.name.text);
              }}
              variant="outline"
            >
              {t("retry")}
            </Button>
          ) : null}
        </View>
      ) : null}
      {task.readOnly === true ? (
        <Text variant="caption">{t("readOnly")}</Text>
      ) : null}
      <WriteFailureNotice failure={failure} message={t("saveFailed")} />
      <View className="flex-row flex-wrap gap-2">
        <TaskChoiceRow
          disabled={!editable || saving}
          icon={isTaskClosed(values.status) ? CircleCheckIcon : CircleIcon}
          label={t("statusTitle")}
          value={
            isTaskStatus(values.status)
              ? matter(`status.${values.status}`)
              : values.status
          }
          choices={TASK_STATUSES.map((status) => ({
            key: status,
            label: matter(`status.${status}`),
            selected: status === values.status,
            choose: () => {
              if (status !== values.status) {
                save({ type: "status", value: status });
              }
            },
          }))}
        />
        <TaskChoiceRow
          disabled={!editable || saving}
          icon={FlagIcon}
          empty={values.priority === "none"}
          label={t("priorityTitle")}
          value={values.priority === "none" ? t("priorityTitle") : priorityName}
          choices={ENTITY_PRIORITIES.map((priority) => ({
            key: priority,
            label: t(`priority.${priority}`),
            selected: priority === values.priority,
            choose: () => {
              if (priority !== values.priority) {
                save({ type: "priority", value: priority });
              }
            },
          }))}
        />
      </View>
      <View className="border-border border-y">
        <TaskDue
          editable={editable}
          closed={isTaskClosed(values.status)}
          disabled={!editable || saving}
          dueDate={values.dueDate}
          onChange={(dueDate) => {
            save({ type: "dueDate", value: dueDate });
          }}
        />
        <Separator />
        <MatterName matterId={matterId} fallback={t("openMatter")}>
          {(name, details) => (
            <DetailFieldRow
              media={details ? <MatterTile matter={details} size={22} /> : null}
              label={t("matterTitle")}
              value={name}
              disabled={saving}
              onPress={() =>
                router.push({
                  pathname: "/matter/[workspaceId]",
                  params: { workspaceId: matterId, name },
                })
              }
            />
          )}
        </MatterName>
        <Separator />
        <TaskAssignees
          disabled={!editable || saving}
          initial={task.assignees}
          matterId={matterId}
          source={source}
          taskId={taskId}
        />
      </View>
      <Subtasks
        editable={editable}
        initial={task.children}
        // Read again, the subtasks start from what was read. A change to one
        // leaves the task's own version as it was.
        key={task.children.map(taskVersion).join(",")}
        onOutdated={onOutdated}
        source={source}
        writers={children}
      />
      <LinkedItems task={task} />
      <TaskComments
        commentId={commentId}
        matterId={matterId}
        onCommentShown={onCommentShown}
        source={source}
        taskId={taskId}
      />
    </View>
  );
};

const TaskHeader = ({
  inline,
  saving,
  deletable,
  onClose,
  remove,
}: {
  inline: boolean;
  saving: boolean;
  deletable: boolean;
  onClose: () => void;
  remove: (onFailure?: () => void) => void;
}) => {
  const t = useTranslations("tasks");
  const matter = useTranslations("matter");
  const tabs = useTranslations("tabs");

  const ui = useUiColors();
  const [actions, setActions] = useState(false);
  const back = (
    <Button
      variant="plain"
      className="size-11 items-center justify-center"
      accessibilityLabel={tabs("close")}
      disabled={saving}
      onPress={onClose}
    >
      <BackIcon color={ui.foreground} size={20} />
    </Button>
  );
  const openActions = () => {
    if (Platform.OS !== "ios") {
      setActions(true);
      return;
    }
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: [t("delete"), t("cancel")],
        cancelButtonIndex: 1,
        destructiveButtonIndex: 0,
      },
      (index) => {
        if (index === 0) {
          remove();
        }
      },
    );
  };
  const more = deletable ? (
    <Button
      variant="plain"
      className="size-11 items-center justify-center"
      accessibilityLabel={tabs("more")}
      accessibilityState={Platform.OS === "ios" ? {} : { expanded: actions }}
      disabled={saving}
      onPress={openActions}
    >
      <EllipsisIcon color={ui.foreground} size={22} />
    </Button>
  ) : null;
  const title = matter("kind.task");
  return (
    <>
      {inline ? (
        <View className="flex-row items-center gap-2">
          {back}
          <Text accessibilityRole="header" className="flex-1" variant="label">
            {title}
          </Text>
          {more}
        </View>
      ) : (
        <Stack.Screen
          options={{
            headerShown: true,
            gestureEnabled: !saving,
            headerBackVisible: false,
            title,
            headerLeft: () => back,
            headerRight: () => more,
          }}
        />
      )}
      {deletable ? (
        <Sheet
          open={actions}
          onOpenChange={(open) => {
            if (!saving) {
              setActions(open);
            }
          }}
        >
          <SheetPopup>
            <SheetPanel>
              <SheetHeader>
                <SheetTitle>{matter("kind.task")}</SheetTitle>
                <SheetClose disabled={saving}>{tabs("close")}</SheetClose>
              </SheetHeader>
              <Button
                disabled={saving}
                onPress={() => {
                  // Keep the native menu over Android’s draggable detail sheet until deletion finishes.
                  remove(() => setActions(false));
                }}
                variant="destructive-ghost"
              >
                {t("delete")}
              </Button>
              {saving ? <Loader /> : null}
            </SheetPanel>
          </SheetPopup>
        </Sheet>
      ) : null}
    </>
  );
};

const TaskChoiceRow = ({
  choices,
  disabled,
  icon: Icon,
  empty = false,
  tone,
  label,
  value,
}: {
  choices: readonly {
    key: string;
    label: string;
    selected: boolean;
    choose: () => void;
  }[];
  disabled: boolean;
  icon?: LucideIcon;
  empty?: boolean;
  tone?: "overdue" | "today" | undefined;
  label: string;
  value: string;
}) => {
  const t = useTranslations("tasks");
  const ui = useUiColors();
  const [showChoices, setExpanded] = useState(false);
  const expanded = showChoices && !disabled;
  const selectedLabel =
    choices.find((choice) => choice.selected)?.label ?? value;
  const open = () => {
    if (Platform.OS !== "ios") {
      setExpanded((current) => !current);
      return;
    }
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: label,
        message: selectedLabel,
        options: [...choices.map((choice) => choice.label), t("cancel")],
        cancelButtonIndex: choices.length,
      },
      (index) => {
        if (index >= 0 && index < choices.length) {
          choices.at(index)?.choose();
        }
      },
    );
  };
  return (
    <>
      {Icon ? (
        <Button
          className="max-w-full flex-row items-center gap-2"
          size="touch"
          variant="outline"
          accessibilityLabel={label}
          accessibilityValue={{ text: selectedLabel }}
          accessibilityState={Platform.OS === "ios" ? {} : { expanded }}
          disabled={disabled}
          onPress={open}
        >
          <Icon size={16} color={ui.mutedForeground} />
          <Text
            className={empty ? "text-muted-foreground shrink" : "shrink"}
            variant="label"
          >
            {value}
          </Text>
          {disabled ? null : (
            <ChevronDownIcon color={ui.mutedForeground} size={14} />
          )}
        </Button>
      ) : (
        <DetailFieldRow
          empty={empty}
          tone={tone}
          disabled={disabled}
          {...(Platform.OS === "ios" ? {} : { expanded })}
          label={label}
          onPress={open}
          value={value}
        />
      )}
      {expanded ? (
        <View className="w-full px-3">
          {choices.map((choice) => (
            <Button
              accessibilityRole="radio"
              accessibilityState={{ checked: choice.selected }}
              key={choice.key}
              onPress={() => {
                setExpanded(false);
                choice.choose();
              }}
              size="row"
              variant="ghost"
            >
              <Text className="flex-1">{choice.label}</Text>
              {choice.selected ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </Button>
          ))}
        </View>
      ) : null}
    </>
  );
};

/**
 * When the task is due: none, a preset from today, or any day from the
 * calendar, as the new task sheet offers them. A choice saves at once.
 */
const TaskDue = ({
  editable,
  closed,
  disabled,
  dueDate,
  onChange,
}: {
  editable: boolean;
  disabled: boolean;
  closed: boolean;
  dueDate: string | null;
  onChange: (dueDate: string | null) => void;
}) => {
  const t = useTranslations("tasks");
  const format = useFormatter();
  const timeZone = useTimeZone() ?? "UTC";
  const today = dayAt(epochMilliseconds(), timeZone);
  const [picking, setPicking] = useState(false);
  const control = taskDueControl({
    disabled,
    dueDate,
    onChange,
    picking,
    platform: Platform.OS,
    setPicking,
    today,
  });

  const date =
    dueDate === null
      ? t(editable ? "addDate" : "dueChoice.none")
      : format.dateTime(pickerDate(dueDate, { timeZone, plainTime: "12:00" }), {
          day: "numeric",
          month: "short",
          weekday: "short",
          timeZone,
        });
  const tone = taskDueEmphasis(dueDate, today, closed);
  let value = date;
  if (tone === "today") {
    value = t("due.today");
  }
  if (tone === "overdue") {
    value = `${date} · ${t("due.overdue")}`;
  }
  const row = {
    tone,
    empty: dueDate === null,
    label: t("dueTitle"),
    value,
    disabled,
  };
  if (control.type === "menu") {
    return (
      <TaskChoiceRow
        {...row}
        choices={control.choices.map((choice) => ({
          ...choice,
          label: t(`dueChoice.${choice.key}`),
        }))}
      />
    );
  }
  return (
    <View>
      <DetailFieldRow
        {...row}
        expanded={control.calendar !== null}
        onPress={control.onPress}
      />
      {control.calendar === null ? null : (
        <>
          <DueDatePicker {...control.calendar} />
          {control.shortcuts.length === 0 ? null : (
            <View className="flex-row flex-wrap justify-evenly px-2 pb-2">
              {control.shortcuts.map((choice) => (
                <Button
                  key={choice.key}
                  onPress={choice.choose}
                  size="touch"
                  variant="ghost"
                >
                  {t(`dueChoice.${choice.key}`)}
                </Button>
              ))}
            </View>
          )}
        </>
      )}
    </View>
  );
};

/**
 * The task's subtasks, each ticked done or open again with a tap, as the
 * web's subtask list does. A change shows at once and goes back if it does
 * not save.
 */
const Subtasks = ({
  editable,
  initial,
  onOutdated,
  source,
  writers,
}: {
  editable: boolean;
  initial: TaskDetail["children"];
  onOutdated: () => void;
  source: AccessTokenSource;
  writers: ReadTask["children"];
}) => {
  const t = useTranslations("tasks");
  const ui = useUiColors();
  const { end } = useSession();
  const changed = useChanged();
  const [statuses, setStatuses] = useState<ReadonlyMap<string, string>>(
    () =>
      new Map(
        initial.map(({ id, status }) => [id, status ?? TASK_STATUS.OPEN]),
      ),
  );
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [saving, startSaving] = useTransition();
  if (initial.length === 0) {
    return null;
  }

  const toggle = (id: string) => {
    const before = statuses.get(id) ?? TASK_STATUS.OPEN;
    const next = isTaskClosed(before) ? TASK_STATUS.OPEN : TASK_STATUS.DONE;
    const set = (status: string) => {
      setStatuses((current) => new Map(current).set(id, status));
    };
    set(next);
    startSaving(async () => {
      setFailure(null);
      const writer = writers.get(id) ?? panic(`Subtask ${id} was not read`);
      const saved = await writer.save({ type: "status", value: next });
      if (Result.isOk(saved)) {
        changed("tasks");
        return;
      }
      set(before);
      if (saved.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setFailure(writeFailure(saved.error));
      if (isTaskOutdated(saved.error)) {
        onOutdated();
      }
    });
  };

  return (
    <View className="gap-2">
      <SectionTitle title={`${t("subtasks")} (${initial.length})`} />
      <PickerCard>
        {initial.map((child, index) => {
          const done = isTaskClosed(statuses.get(child.id) ?? TASK_STATUS.OPEN);
          return (
            <PickerRow
              accessibilityRole="checkbox"
              accessibilityState={{ checked: done }}
              disabled={!editable || saving}
              key={child.id}
              onPress={() => {
                toggle(child.id);
              }}
              last={index === initial.length - 1}
            >
              {done ? (
                <CircleCheckIcon color={ui.successForeground} size={18} />
              ) : (
                <CircleIcon color={ui.mutedForeground} size={18} />
              )}
              <TaskName
                className="flex-1"
                name={child.name}
                numberOfLines={2}
                variant="rowTitle"
              />
            </PickerRow>
          );
        })}
      </PickerCard>
      <WriteFailureNotice failure={failure} message={t("statusFailed")} />
    </View>
  );
};

/** The items the task links to and that link to it, as the web lists them. */
const LinkedItems = ({ task }: { task: TaskDetail }) => {
  const t = useTranslations("search.type");
  const matter = useTranslations("matter");
  const ui = useUiColors();
  const links = taskLinks(task);
  if (links.length === 0) {
    return null;
  }
  return (
    <View className="gap-2">
      <SectionTitle title={t("link")} />
      <View className="border-border bg-card rounded-xl border px-3">
        {links.map((link, index) => (
          <View
            className={`flex-row items-center gap-3 py-3 ${
              index === 0 ? "" : "border-border border-t"
            }`}
            key={link.id}
          >
            <LinkIcon color={ui.mutedForeground} size={16} />
            {link.kind === "task" ? (
              <TaskName
                className="flex-1"
                name={link.name}
                numberOfLines={2}
                variant="rowTitle"
              />
            ) : (
              <Text className="flex-1" numberOfLines={2} variant="rowTitle">
                {link.name === null || link.name === ""
                  ? matter("untitled")
                  : link.name}
              </Text>
            )}
            {link.kind === "folder" ||
            link.kind === "document" ||
            link.kind === "task" ? (
              <Text variant="caption">{matter(`kind.${link.kind}`)}</Text>
            ) : null}
          </View>
        ))}
      </View>
    </View>
  );
};
