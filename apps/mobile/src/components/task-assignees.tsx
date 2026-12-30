import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { DetailFieldRow } from "@/components/detail-field-row";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { CheckIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import type { CommentPerson } from "@/state/comments";
import { listTaskPeople } from "@/state/task-comments";
import { assigneesWithoutAccess, setTaskAssignee } from "@/state/tasks";
import type { TaskDetail } from "@/state/tasks";
import { useUiColors } from "@/theme";

type Assignee = { readonly userId: string; readonly name: string | null };

/**
 * Who works on a task, and the people to give it to, everyone who can open
 * the matter: a tap on a person assigns or unassigns them at once, as the
 * web's assignee picker does. The people load the first time the list opens. A change in flight
 * belongs to this component, not to the list, so closing and reopening the
 * list neither drops its result nor lets a second change overlap it.
 */
export const TaskAssignees = ({
  disabled,
  initial,
  matterId,
  source,
  taskId,
}: {
  disabled: boolean;
  initial: TaskDetail["assignees"];
  matterId: string;
  source: AccessTokenSource;
  taskId: string;
}) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  const changed = useChanged();
  const [assignees, setAssignees] = useState<readonly Assignee[]>(() =>
    initial.map(({ userId, user }) => ({
      userId,
      name: user?.name ?? null,
    })),
  );
  const [people, setPeople] = useState<Promise<
    Result<CommentPerson[], ApiError>
  > | null>(null);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [saving, startSaving] = useTransition();
  const names = assignees.map((assignee) => assignee.name ?? t("someone"));
  const toggle = (person: Assignee, assign: boolean) => {
    startSaving(async () => {
      setFailure(null);
      const saved = await setTaskAssignee({
        assigned: assign,
        fetch,
        matterId,
        source,
        taskId,
        userId: person.userId,
      });
      if (Result.isOk(saved)) {
        // Applied to the list as it is now, which a later change may
        // already have moved on from.
        setAssignees((current) =>
          assign
            ? [
                ...current.filter(
                  (assignee) => assignee.userId !== person.userId,
                ),
                { userId: person.userId, name: person.name },
              ]
            : current.filter((assignee) => assignee.userId !== person.userId),
        );
        changed("tasks");
        return;
      }
      if (saved.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setFailure(writeFailure(saved.error));
    });
  };

  return (
    <View>
      <DetailFieldRow
        disabled={disabled}
        expanded={people !== null && !disabled}
        add
        label={t("people")}
        loading={saving}
        onPress={() => {
          if (people !== null) {
            setPeople(null);
            return;
          }
          setPeople(listTaskPeople({ fetch, matterId, source }));
        }}
        empty={names.length === 0}
        value={names.length === 0 ? t("nobody") : names.join(", ")}
      />
      {people === null || disabled ? null : (
        <View className="px-3">
          <Suspense fallback={<Loader />}>
            <PeopleChecklist
              assigned={new Set(assignees.map((assignee) => assignee.userId))}
              assignees={assignees}
              load={people}
              onToggle={toggle}
              saving={saving}
              source={source}
            />
          </Suspense>
        </View>
      )}
      <WriteFailureNotice failure={failure} message={t("assignFailed")} />
    </View>
  );
};

/**
 * The people a matter's tasks can go to, each with a check when `assigned`
 * holds them; a tap hands the person and the wanted state to `onToggle`.
 * Those of `assignees` who can no longer open the matter come first, so the
 * task can still be taken from them.
 */
export const PeopleChecklist = ({
  assigned,
  assignees,
  load,
  onToggle,
  saving,
  source,
}: {
  assigned: ReadonlySet<string>;
  assignees: readonly Assignee[];
  load: Promise<Result<CommentPerson[], ApiError>>;
  onToggle: (person: Assignee, assign: boolean) => void;
  saving: boolean;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("tasks");
  const ui = useUiColors();
  const { end } = useSession();
  const loaded = use(load);

  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return <Text variant="error">{t("comments.peopleFailed")}</Text>;
  }

  const former = assigneesWithoutAccess(assignees, loaded.value);
  const rows = [
    ...former.map((person) => ({ person, hasAccess: false })),
    ...loaded.value.map((person) => ({ person, hasAccess: true })),
  ];
  return (
    <View>
      {rows.map(({ person, hasAccess }) => {
        const isAssigned = assigned.has(person.userId);
        return (
          <Button
            accessibilityRole="checkbox"
            accessibilityState={{ checked: isAssigned }}
            disabled={saving}
            key={person.userId}
            onPress={() => {
              onToggle(person, !isAssigned);
            }}
            size="row"
            variant="ghost"
          >
            <View className="border-border flex-1 flex-row items-center gap-3 border-b py-2">
              <Text
                className={
                  hasAccess ? "flex-1" : "text-muted-foreground flex-1"
                }
                numberOfLines={1}
                variant="rowTitle"
              >
                {person.name ?? t("someone")}
              </Text>
              {hasAccess ? null : (
                <Text variant="caption">{t("noAccess")}</Text>
              )}
              {isAssigned ? (
                <CheckIcon color={ui.foreground} size={18} />
              ) : null}
            </View>
          </Button>
        );
      })}
    </View>
  );
};
