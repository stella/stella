import type { ReactNode } from "react";

import { panic } from "better-result";
import { Linking, ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { useDictationNotice } from "@/components/dictate-button";
import { DictationLevel } from "@/components/dictation-signal";
import { dictationClock } from "@/components/kept-recording-words";
import { KeptRecordings } from "@/components/kept-recordings";
import { HOLD_TO_TALK_MS, useDictation } from "@/components/use-dictation";
import { CheckIcon, DictateIcon } from "@/icons.gen";
import type { Dictated } from "@/state/dictation";
import { DICTATION_TOTAL_MAX_MS } from "@/state/dictation-chunks";
import { useUiColors } from "@/theme";

/** The round button every state has in the same place. */
const ROUND = "size-20";

/**
 * The dictation screen's frame: what is said above, and below it the
 * controls, in the same place and room whatever the dictation is doing, so
 * nothing moves as it goes from ready to done.
 */
const Stage = ({
  children,
  controls,
}: {
  children: ReactNode;
  controls: ReactNode;
}) => {
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  return (
    <View
      className="bg-background flex-1 px-5"
      style={{ paddingBottom: Math.max(insets.bottom, 20) }}
    >
      <View className="flex-1 items-center justify-center gap-5">
        {children}
      </View>
      <View style={{ height: 88 + 56 * Math.min(fontScale, 2) }}>
        {controls}
      </View>
    </View>
  );
};

/** The round button in the middle, whatever stands at its side, and its hint. */
const RoundControls = ({
  children,
  hint,
  side,
}: {
  children: ReactNode;
  hint: string;
  side?: ReactNode;
}) => (
  <>
    <View className="flex-row items-center">
      <View className="flex-1 items-center">{side}</View>
      {children}
      <View className="flex-1" />
    </View>
    <Text className="pt-3 text-center" variant="caption">
      {hint}
    </Text>
  </>
);

/** Two ways out of a dictation that gave no text, the main one trailing. */
const Choices = ({
  other,
  children,
}: {
  other?: ReactNode;
  children: ReactNode;
}) => (
  <View className="flex-1 justify-end gap-2">
    {other}
    <View className="flex-row gap-2">{children}</View>
  </View>
);

/** While a recording is on its way to text. */
export const TranscribingStage = ({
  elapsedMs,
}: {
  elapsedMs?: number | undefined;
}) => {
  const t = useTranslations("chat");
  return (
    <Stage
      controls={
        <RoundControls hint="">
          <View
            className={`bg-muted items-center justify-center rounded-full ${ROUND}`}
          >
            <Loader />
          </View>
        </RoundControls>
      }
    >
      {elapsedMs === undefined ? null : (
        <>
          <Clock elapsedMs={elapsedMs} tone="muted" />
          {/* The meter's room, so the words below it stay where they were. */}
          <View className="h-[34px]" />
        </>
      )}
      <Text accessibilityLiveRegion="polite" variant="caption">
        {t("dictationTranscribing")}
      </Text>
    </Stage>
  );
};

/** A dictation that failed where only its own sheet can try it again. */
export const FailedStage = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslations("chat");
  return (
    <Stage
      controls={
        <Choices>
          <Button className="flex-1" onPress={onRetry}>
            {t("retry")}
          </Button>
        </Choices>
      }
    >
      <Text className="text-center">{t("dictationFailed")}</Text>
    </Stage>
  );
};

/**
 * Records a dictation: one button in one place, which starts it, ends it
 * and shows it on its way to text. One not transcribed yet says why, plays
 * back, and is tried again or discarded; the text goes to `onText`.
 */
export const DictationStage = ({
  onText,
  silent,
}: {
  onText: (dictated: Dictated) => void;
  /** The recording this screen opened with held no speech. */
  silent: boolean;
}) => (
  <DictationStageView
    dictation={useDictation(onText, { field: "document", takesOne: true })}
    silent={silent}
  />
);

/** The stage as the dictation stands. */
export const DictationStageView = ({
  dictation,
  silent,
}: {
  dictation: ReturnType<typeof useDictation>;
  silent: boolean;
}) => {
  const t = useTranslations("quickDictation");
  const chat = useTranslations("chat");
  const link = useTranslations("link");
  const ui = useUiColors();
  const notice = useDictationNotice(dictation.notice);
  const { phase } = dictation;

  // One button, the microphone and then done, so a press held on the
  // microphone is still the same press when recording starts.
  const round = (
    <Button
      accessibilityHint={phase === "idle" ? chat("dictateHoldHint") : undefined}
      accessibilityLabel={
        phase === "idle" ? t("record") : chat("dictationFinish")
      }
      className={ROUND}
      delayLongPress={HOLD_TO_TALK_MS}
      icon={
        phase === "idle" ? (
          <DictateIcon color={ui.primaryForeground} size={34} />
        ) : (
          <CheckIcon color={ui.primaryForeground} size={34} />
        )
      }
      key="microphone"
      onLongPress={phase === "idle" ? dictation.hold : undefined}
      onPress={phase === "idle" ? dictation.start : dictation.finish}
      onPressOut={dictation.release}
      size="icon-xl"
    />
  );

  switch (phase) {
    case "recording":
      return (
        <Stage
          controls={
            <RoundControls
              hint={t("finishHint")}
              side={
                <Button onPress={dictation.cancel} variant="ghost">
                  {link("cancel")}
                </Button>
              }
            >
              {round}
            </RoundControls>
          }
        >
          <Clock elapsedMs={dictation.elapsedMs} tone="default" />
          <DictationLevel level={dictation.level} />
          <Text
            accessibilityLiveRegion="polite"
            className="text-center"
            variant={dictation.noSignal ? "error" : "caption"}
          >
            {dictation.noSignal
              ? chat("dictationNoSignal")
              : t("listening", {
                  limit: dictationClock(DICTATION_TOTAL_MAX_MS),
                })}
          </Text>
        </Stage>
      );
    case "transcribing":
      return <TranscribingStage elapsedMs={dictation.elapsedMs} />;
    case "idle":
      if (dictation.offered) {
        return <OfferedStage onOpen={dictation.pasteOffered} />;
      }
      if (dictation.waiting.length > 0) {
        return <KeptStage dictation={dictation} notice={notice} />;
      }
      if (dictation.notice === "denied") {
        return <NoMicrophoneStage />;
      }
      return (
        <Stage
          controls={
            <RoundControls hint={chat("dictateHoldHint")}>
              {round}
            </RoundControls>
          }
        >
          <Text
            accessibilityLiveRegion="polite"
            className="text-center"
            variant={notice === undefined ? "caption" : "body"}
          >
            {notice ?? (silent ? chat("dictationSilent") : t("intro"))}
          </Text>
        </Stage>
      );
    default:
      phase satisfies never;
      return panic("A dictation is in no known phase");
  }
};

const Clock = ({
  elapsedMs,
  tone,
}: {
  elapsedMs: number;
  tone: "default" | "muted";
}) => (
  <Text
    accessibilityLabel={dictationClock(elapsedMs)}
    className={tone === "muted" ? "text-muted-foreground" : ""}
    maxFontSizeMultiplier={1.4}
    style={{
      fontSize: 56,
      fontVariant: ["tabular-nums"],
      fontWeight: "300",
      lineHeight: 64,
    }}
  >
    {dictationClock(elapsedMs)}
  </Text>
);

/** Without the microphone there is one thing to do: allow it. */
const NoMicrophoneStage = () => {
  const t = useTranslations("chat");
  return (
    <Stage
      controls={
        <Choices>
          <Button
            className="flex-1"
            onPress={() => {
              void Linking.openSettings();
            }}
          >
            {t("dictationOpenSettings")}
          </Button>
        </Choices>
      }
    >
      <Text className="text-center">{t("dictationDenied")}</Text>
    </Stage>
  );
};

/** A dictation transcribed after its screen had closed. */
const OfferedStage = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslations("quickDictation");
  const chat = useTranslations("chat");
  return (
    <Stage
      controls={
        <Choices>
          <Button className="flex-1" onPress={onOpen}>
            {chat("dictationPaste")}
          </Button>
        </Choices>
      }
    >
      <Text className="text-center">{t("activityReady")}</Text>
    </Stage>
  );
};

/**
 * Recordings kept on the phone, and apart from them the one button that
 * starts a new one.
 */
const KeptStage = ({
  dictation,
  notice,
}: {
  dictation: ReturnType<typeof useDictation>;
  notice: string | undefined;
}) => {
  const t = useTranslations("quickDictation");
  const chat = useTranslations("chat");
  const ui = useUiColors();
  const insets = useSafeAreaInsets();
  return (
    <View className="bg-background flex-1">
      <ScrollView contentContainerClassName="p-4" className="flex-1">
        <KeptRecordings
          onDiscard={dictation.discardWaiting}
          onRetry={dictation.retryWaiting}
          recordings={dictation.waiting}
          shownId={dictation.shownId}
        />
      </ScrollView>
      <View
        className="border-border flex-row items-center justify-end gap-3 border-t px-4 pt-4"
        style={{ paddingBottom: Math.max(insets.bottom, 16) }}
      >
        {notice === undefined ? (
          <Text variant="rowTitle">{t("newRecording")}</Text>
        ) : (
          <Text
            accessibilityLiveRegion="polite"
            className="flex-1"
            variant="caption"
          >
            {notice}
          </Text>
        )}
        {dictation.notice === "denied" ? (
          <Button
            onPress={() => {
              void Linking.openSettings();
            }}
          >
            {chat("dictationOpenSettings")}
          </Button>
        ) : (
          <Button
            accessibilityLabel={t("newRecording")}
            className="size-16"
            icon={<DictateIcon color={ui.foreground} size={28} />}
            onPress={dictation.start}
            size="icon-xl"
            variant="secondary"
          />
        )}
      </View>
    </View>
  );
};
