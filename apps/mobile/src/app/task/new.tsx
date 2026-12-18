import { Suspense, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { Platform, ScrollView, View } from "react-native";
import { useFormatter, useTimeZone, useTranslations } from "use-intl";

import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { ChoiceChip } from "@/components/choice-chip";
import { DictateButton } from "@/components/dictate-button";
import { DueDatePicker } from "@/components/due-date-picker";
import { screenStyles } from "@/components/empty-state-screen";
import { MatterPicker } from "@/components/matter-picker";
import { MemberList } from "@/components/task-assignees";
import { useDictationField } from "@/components/use-dictation-field";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { createPutIntent } from "@/state/api-request";
import { listMatters } from "@/state/matters";
import { pickerDate } from "@/state/picked-day";
import {
  chosenDueDate,
  createTask,
  dayAt,
  DUE_CHOICES,
  listMatterMembers,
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
  const tabs = useTranslations("tabs");
  const router = useRouter();
  const { end } = useSession();
  const changed = useChanged();
  const format = useFormatter();
  const timeZone = useTimeZone() ?? "UTC";
  const params = useLocalSearchParams<{ matterId?: string }>();
  const today = dayAt(epochMilliseconds(), timeZone);
  const [intent] = useState(() => createPutIntent(randomUUID));
  const [name, setName] = useState("");
  const field = useDictationField(name, setName);
  const [due, setDue] = useState<DueChoice>("none");
  const [pickedOn, setPickedOn] = useState(() =>
    today.add({ days: 1 }).toString(),
  );
  const [matterId, setMatterId] = useState(params.matterId ?? null);
  // The chosen matter's members, loading; held in a box so a new matter
  // replaces the load rather than chaining onto it.
  const membersOf = (id: string | null) =>
    id === null
      ? null
      : { load: listMatterMembers({ fetch, matterId: id, source }) };
  const [members, setMembers] = useState(() => membersOf(matterId));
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
  const [matters] = useState(async () => {
    const result = await listMatters({ fetch, source });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return result;
  });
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
          members === null ? null : await members.load,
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
        router.back();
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
          unstable_headerLeftItems: () => [
            {
              disabled: adding,
              label: tabs("close"),
              onPress: () => {
                intent.reset();
                router.back();
              },
              type: "button",
            },
          ],
          unstable_headerRightItems: () => [
            {
              disabled: !ready,
              label: t("add"),
              onPress: add,
              type: "button",
              variant: "done",
            },
          ],
        }}
      />
      <ScrollView
        alwaysBounceVertical={false}
        className="bg-background flex-1"
        contentContainerStyle={screenStyles.content}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
      >
        <Input
          accessibilityLabel={t("name")}
          autoFocus
          {...field.inputProps}
          onSubmitEditing={add}
          placeholder={t("name")}
          returnKeyType="done"
          value={name}
        />
        <DictateButton
          field="task"
          matterId={matterId ?? undefined}
          onBusyChange={setDictating}
          onText={field.insert}
        />
        <WriteFailureNotice failure={failure} message={t("addFailed")} />
        <View className="gap-2">
          <View className="px-1">
            <Text variant="section">{t("dueTitle")}</Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            {DUE_CHOICES.map((choice) => (
              <ChoiceChip
                key={choice.key}
                label={t(`dueChoice.${choice.key}`)}
                onPress={() => {
                  setDue(choice.key);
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
                        pickerDate(pickedOn, { timeZone, plainTime: "12:00" }),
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
        <View className="gap-2">
          <View className="px-1">
            <Text variant="section">{t("matterTitle")}</Text>
          </View>
          <Suspense fallback={<Loader />}>
            <MatterPicker
              matters={matters}
              onSelect={(id) => {
                setMatterId(id);
                setMembers(membersOf(id));
              }}
              selected={matterId}
            />
          </Suspense>
        </View>
        {members === null ? null : (
          <View className="gap-2">
            <View className="px-1">
              <Text variant="section">{t("assignedTo")}</Text>
            </View>
            <Suspense fallback={<Loader />}>
              <MemberList
                assigned={chosen}
                load={members.load}
                onToggle={(member, assign) => {
                  setChosen((current) => {
                    const next = new Set(current);
                    if (assign) {
                      next.add(member.userId);
                    } else {
                      next.delete(member.userId);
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

export default NewTaskScreen;
