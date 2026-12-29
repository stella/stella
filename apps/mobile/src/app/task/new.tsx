import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { Stack, useLocalSearchParams } from "expo-router";
import { Platform, ScrollView, View } from "react-native";
import { useFormatter, useTimeZone, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { ChoiceChip } from "@/components/choice-chip";
import { DetailFieldRow } from "@/components/detail-field-row";
import { DictateButton } from "@/components/dictate-button";
import { DueDatePicker } from "@/components/due-date-picker";
import { screenStyles } from "@/components/empty-state-screen";
import {
  linkedFormAction,
  useLinkedScreen,
} from "@/components/linked-screen-header";
import { MatterPicker } from "@/components/matter-picker";
import { MatterTile } from "@/components/matter-tile";
import { PeopleChecklist } from "@/components/task-assignees";
import { useDictationField } from "@/components/use-dictation-field";
import { useTextStart } from "@/components/use-text-start";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { createPutIntent } from "@/state/api-request";
import { listMatters } from "@/state/matters";
import { pickerDate } from "@/state/picked-day";
import { listTaskPeople } from "@/state/task-comments";
import {
  chosenDueDate,
  createTask,
  dayAt,
  DUE_CHOICES,
  newTaskAssignees,
} from "@/state/tasks";
import type { DueChoice } from "@/state/tasks";

/**
 * A new task, presented as a sheet over the tasks: its name, when it is due
 * (a preset or any day from the calendar), the matter it belongs to and who
 * works on it, the creator to begin with. The bar's Add creates it, and the
 * tasks underneath load afresh.
 */
const NewTaskScreen = () => {
  const { state } = useSession();
  return state.status === "signed-in" ? (
    <NewTaskForm source={state.source} />
  ) : null;
};

const NewTaskForm = ({ source }: { source: AccessTokenSource }) => {
  const t = useTranslations("tasks");
  const { end } = useSession();
  const changed = useChanged();
  const format = useFormatter();
  const timeZone = useTimeZone() ?? "UTC";
  const params = useLocalSearchParams<{ matterId?: string }>();
  const today = dayAt(epochMilliseconds(), timeZone);
  const [intent] = useState(() => createPutIntent(randomUUID));
  const [name, setName] = useState("");
  const field = useDictationField(name, setName);
  const textAlign = useTextStart();
  const [when, setWhen] = useState(false);
  const [where, setWhere] = useState(false);
  const [due, setDue] = useState<DueChoice>("none");
  const [pickedOn, setPickedOn] = useState(() =>
    today.add({ days: 1 }).toString(),
  );
  const [matterId, setMatterId] = useState(params.matterId ?? null);
  // The people the chosen matter's tasks can go to, loading; held in a box so a new matter
  // replaces the load rather than chaining onto it.
  const peopleOf = (id: string | null) =>
    id === null
      ? null
      : { load: listTaskPeople({ fetch, matterId: id, source }) };
  const [people, setPeople] = useState(() => peopleOf(matterId));
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => {
    // Signed out meanwhile: no one is preselected, and adding fails as
    // signed out.
    const session = source.session();
    return new Set(session === undefined ? [] : [session.userId]);
  });
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  // Adding waits for a dictation to land in the name: closing the form drops it.
  const [dictating, setDictating] = useState(false);
  const [adding, startAdding] = useTransition();
  const screen = useLinkedScreen({
    beforeClose: () => intent.reset(),
    busy: adding,
    fallback: "/tasks",
    presentation: "modal",
  });
  const loadMatters = async () => {
    const result = await listMatters({ fetch, source });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return result;
  };
  const [matters, setMatters] = useState(loadMatters);
  const dueLabel =
    due === "pick"
      ? format.dateTime(
          pickerDate(pickedOn, { timeZone, plainTime: "12:00" }),
          { day: "numeric", month: "short", weekday: "short", timeZone },
        )
      : t(`dueChoice.${due}`);
  const ready = matterId !== null && !adding && !dictating;

  const add = () => {
    if (matterId === null || adding || dictating) {
      return;
    }
    const days = DUE_CHOICES.find((choice) => choice.key === due)?.days ?? null;
    const dueDate = chosenDueDate(
      { days, picked: due === "pick" ? pickedOn : null },
      today,
    );
    const taskName = name.trim();
    const learned = field.learnOnceSent(taskName);
    startAdding(async () => {
      setFailure(null);
      const created = await createTask({
        assigneeIds: newTaskAssignees(
          chosen,
          people === null ? null : await people.load,
        ),
        dueDate,
        fetch,
        intent,
        matterId,
        name: taskName,
        source,
      });
      if (Result.isOk(created)) {
        learned();
        changed("tasks");
        screen.completed();
        return;
      }
      if (created.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setFailure(writeFailure(created.error));
    });
  };

  return (
    <>
      <Stack.Screen
        options={{
          title: t("newTask"),
          ...screen.options,
          ...linkedFormAction({
            disabled: !ready,
            label: t("add"),
            onPress: add,
          }),
        }}
      />
      <ScrollView
        alwaysBounceVertical={false}
        className="bg-background flex-1"
        contentContainerStyle={screenStyles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <View className="flex-row flex-wrap items-center gap-2">
          <View className="grow basis-48">
            <Input
              unstyled
              className="min-h-12 text-2xl"
              accessibilityLabel={t("name")}
              style={{ textAlign }}
              autoFocus
              {...field.inputProps}
              onSubmitEditing={add}
              placeholder={t("name")}
              returnKeyType="done"
              value={name}
            />
          </View>
          <DictateButton
            field="task"
            matterId={matterId ?? undefined}
            onBusyChange={setDictating}
            onText={field.insert}
          />
        </View>
        <WriteFailureNotice failure={failure} message={t("addFailed")} />
        <View className="border-border border-y">
          <DetailFieldRow
            label={t("dueTitle")}
            disabled={adding}
            expanded={when}
            onPress={() => setWhen((open) => !open)}
            empty={due === "none"}
            value={due === "none" ? t("addDate") : dueLabel}
          />
          {when ? (
            <View className="gap-2 pb-2">
              <View className="flex-row flex-wrap gap-2">
                {DUE_CHOICES.map((choice) => (
                  <ChoiceChip
                    key={choice.key}
                    label={t(`dueChoice.${choice.key}`)}
                    onPress={() => {
                      setDue(choice.key);
                      setWhen(false);
                    }}
                    selected={due === choice.key}
                  />
                ))}
                {/* The web build has no calendar to pick a day from. */}
                {Platform.OS === "web" ? null : (
                  <ChoiceChip
                    label={
                      due === "pick"
                        ? format.dateTime(
                            pickerDate(pickedOn, {
                              timeZone,
                              plainTime: "12:00",
                            }),
                            {
                              day: "numeric",
                              month: "short",
                              timeZone,
                              weekday: "short",
                            },
                          )
                        : t("dueChoice.pick")
                    }
                    onPress={() => {
                      setDue("pick");
                    }}
                    selected={due === "pick"}
                  />
                )}
              </View>
              {due === "pick" ? (
                <DueDatePicker
                  day={pickedOn}
                  earliest={today.toString()}
                  onChange={setPickedOn}
                />
              ) : null}
            </View>
          ) : null}
          <View className="border-border border-t">
            <Suspense fallback={<Loader />}>
              <MatterChoice
                matters={matters}
                selected={matterId}
                onRetry={() => {
                  setWhere(true);
                  setMatters(loadMatters());
                }}
                expanded={where}
                onPress={() => setWhere((open) => !open)}
                disabled={adding}
                onSelect={(id) => {
                  setWhere(false);
                  setMatterId(id);
                  setPeople(peopleOf(id));
                }}
              />
            </Suspense>
          </View>
        </View>
        {people === null ? null : (
          <View className="gap-2">
            <View className="px-1">
              <Text variant="section">{t("people")}</Text>
            </View>
            <Suspense fallback={<Loader />}>
              <PeopleChecklist
                assigned={chosen}
                assignees={[]}
                load={people.load}
                onToggle={(person, assign) => {
                  setChosen((current) => {
                    const next = new Set(current);
                    if (assign) {
                      next.add(person.userId);
                    } else {
                      next.delete(person.userId);
                    }
                    return next;
                  });
                }}
                saving={adding}
                source={source}
              />
            </Suspense>
          </View>
        )}
      </ScrollView>
    </>
  );
};

const MatterChoice = ({
  matters,
  selected,
  expanded,
  onRetry,
  onSelect,
  onPress,
  disabled,
}: {
  matters: ReturnType<typeof listMatters>;
  selected: string | null;
  expanded: boolean;
  onRetry: () => void;
  onSelect: (id: string | null) => void;
  onPress: () => void;
  disabled: boolean;
}) => {
  const t = useTranslations("tasks");
  const result = use(matters);
  if (Result.isError(result)) {
    return (
      <View className="gap-2 py-2">
        <Text variant="error">{t("mattersFailed")}</Text>
        <Button variant="outline" onPress={onRetry}>
          {t("retry")}
        </Button>
      </View>
    );
  }
  const chosen = result.value.find((m) => m.id === selected);
  return (
    <>
      <DetailFieldRow
        label={t("matterTitle")}
        empty={!chosen}
        media={chosen ? <MatterTile matter={chosen} size={22} /> : null}
        value={chosen?.name ?? t("chooseMatter")}
        expanded={expanded}
        onPress={onPress}
        disabled={disabled}
      />
      {expanded ? (
        <MatterPicker
          matters={matters}
          onSelect={onSelect}
          selected={selected}
        />
      ) : null}
    </>
  );
};

export default NewTaskScreen;
