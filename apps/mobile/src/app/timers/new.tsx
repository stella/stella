import { Suspense, useState, useTransition } from "react";

import { Result } from "better-result";
import { Stack } from "expo-router";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";

import { useChanged } from "@/components/changes";
import { useDetailTextAlign } from "@/components/detail-field-row";
import { DictateButton } from "@/components/dictate-button";
import { screenStyles } from "@/components/empty-state-screen";
import {
  linkedFormAction,
  useLinkedScreen,
} from "@/components/linked-screen-header";
import { MatterChoice } from "@/components/matter-picker";
import { useDictationField } from "@/components/use-dictation-field";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { listMatters } from "@/state/matters";
import { startTimer } from "@/state/timers";

/**
 * A new timer, presented as a sheet over the timers: what it is for and,
 * if any, its matter. Start begins counting at once and pauses whichever
 * timer was running.
 */
const NewTimerScreen = () => {
  const { state } = useSession();
  return state.status === "signed-in" ? (
    <NewTimerForm source={state.source} />
  ) : null;
};

const NewTimerForm = ({ source }: { source: AccessTokenSource }) => {
  const t = useTranslations("timers");
  const textAlign = useDetailTextAlign();
  const words = useTranslations("timerActivity");
  const { end } = useSession();
  const changed = useChanged();
  const [description, setDescription] = useState("");
  const field = useDictationField(description, setDescription);
  const [matterId, setMatterId] = useState<string | null>(null);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [starting, startStarting] = useTransition();
  const screen = useLinkedScreen({
    busy: starting,
    fallback: "/timers",
    presentation: "modal",
  });
  // Starting waits for a dictation to land in the description: closing the
  // form drops it.
  const [dictating, setDictating] = useState(false);
  const [choosingMatter, setChoosingMatter] = useState(false);
  const loadMatters = async () => {
    const result = await listMatters({ fetch, source });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return result;
  };
  const [matters, setMatters] = useState(loadMatters);

  const start = () => {
    if (dictating || starting) {
      return;
    }
    const learned = field.learnOnceSent(description.trim());
    startStarting(async () => {
      setFailure(null);
      const started = await startTimer({
        description: description.trim() === "" ? null : description.trim(),
        fetch,
        matterId,
        source,
      });
      if (Result.isOk(started)) {
        learned();
        changed("timers");
        screen.completed();
        return;
      }
      if (started.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setFailure(writeFailure(started.error));
    });
  };

  return (
    <>
      <Stack.Screen
        options={{
          title: t("newTimer"),
          ...screen.options,
          ...linkedFormAction({
            disabled: starting || dictating,
            label: t("start"),
            onPress: start,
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
              style={{ textAlign, fontSize: 21, lineHeight: 28 }}
              className="min-h-12"
              disabled={starting}
              accessibilityLabel={t("description")}
              {...field.inputProps}
              placeholder={t("description")}
              value={description}
            />
          </View>
          <DictateButton
            atEdge
            field="timer"
            disabled={starting}
            matterId={matterId ?? undefined}
            onBusyChange={setDictating}
            onText={field.insert}
          />
        </View>
        <WriteFailureNotice failure={failure} message={t("startFailed")} />
        <View className="border-border border-y">
          <Suspense fallback={<Loader />}>
            <MatterChoice
              label={t("matterTitle")}
              matters={matters}
              noneLabel={words("noMatter")}
              expanded={choosingMatter}
              disabled={starting}
              onPress={() => setChoosingMatter((open) => !open)}
              onRetry={() => {
                setChoosingMatter(true);
                setMatters(loadMatters());
              }}
              onSelect={(id) => {
                setChoosingMatter(false);
                setMatterId(id);
              }}
              selected={matterId}
            />
          </Suspense>
        </View>
      </ScrollView>
    </>
  );
};

export default NewTimerScreen;
