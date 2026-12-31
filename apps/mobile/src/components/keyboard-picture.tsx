import { createContext, useContext, useState } from "react";

import { AccessibilityInfo, Animated, Platform, View } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { displayLanguageName } from "@stll/locales";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { ArrowUpIcon, CheckIcon, DictateIcon, GlobeIcon } from "@/icons.gen";
import { defaultKeyboardLayout } from "@/state/keyboard-dictation";
import type { KeyboardLayout } from "@/state/keyboard-dictation";
import { keyboardRows } from "@/state/keyboard-guide";
import { useUiColors } from "@/theme";

export const PictureLayout = createContext<KeyboardLayout | null>(null);
const useLetters = () => {
  const explicit = useContext(PictureLayout);
  const locale = useLocale();
  return keyboardRows[explicit ?? defaultKeyboardLayout(locale)];
};

export const KeyboardDemo = ({ motion }: { motion: boolean }) => {
  const t = useTranslations("keyboardDictation");
  const words = t("guideReply").split(" ");
  const [beat, setBeat] = useState(0);
  const wordDelay = beat > words.length ? 530 : 325;
  const sent = !motion || beat > words.length + 2;
  useExternalSyncEffect(() => {
    if (sent) {
      return undefined;
    }
    const next = setTimeout(
      () => setBeat(beat + 1),
      beat === 0 ? 950 : wordDelay,
    );
    return () => clearTimeout(next);
  }, [beat, sent, wordDelay]);
  const ui = useUiColors();
  return (
    <View
      className="border-border overflow-hidden rounded-2xl border"
      pointerEvents="none"
    >
      <View className="gap-3 p-3">
        <View className="flex-row items-center gap-2">
          <View className="bg-muted size-8 items-center justify-center rounded-full">
            <Text variant="caption">EH</Text>
          </View>
          <Text variant="rowTitle">Eva Horská</Text>
        </View>
        <View className="min-h-32 gap-2">
          <View className="bg-muted max-w-4/5 self-start rounded-2xl rounded-bl-sm px-3 py-2">
            <Text>{t("guideQuestion")}</Text>
          </View>
          {sent ? (
            <View className="bg-primary max-w-4/5 self-end rounded-2xl rounded-br-sm px-3 py-2">
              <Text className="text-primary-foreground">{t("guideReply")}</Text>
            </View>
          ) : null}
        </View>
        <View className="border-border min-h-12 flex-row items-center gap-1 rounded-xl border px-3 py-1">
          <Text className="flex-1">
            {sent || beat < 2
              ? t("guideMessage")
              : words.slice(0, beat - 1).join(" ")}
          </Text>
          <ArrowUpIcon size={18} color={ui.foreground} />
        </View>
      </View>
      <View
        className="bg-muted gap-1 p-2"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <MicBar live={!sent && beat > 0} pulse={false} />
        <Letters />
        <LowerKeys />
      </View>
    </View>
  );
};

export const useGuideMotion = () => {
  const [motion, set] = useState(false);
  const [known, ready] = useState(false);
  useMountEffect(() => {
    let mounted = true;
    const update = (reduce: boolean) => {
      if (mounted) {
        set(!reduce);
        ready(true);
      }
    };
    const sub = AccessibilityInfo.addEventListener(
      "reduceMotionChanged",
      update,
    );
    void AccessibilityInfo.isReduceMotionEnabled().then(update, () =>
      update(true),
    );
    return () => {
      mounted = false;
      sub.remove();
    };
  });
  return { known, motion };
};

export const Arrive = ({
  children,
  motion,
  order,
}: React.PropsWithChildren<{ motion: boolean; order: number }>) => {
  const [value] = useState(() => new Animated.Value(1));
  useExternalSyncEffect(() => {
    if (!motion) {
      value.setValue(1);
      return undefined;
    }
    value.setValue(0);
    const animation = Animated.timing(value, {
      toValue: 1,
      duration: 320,
      delay: order * 55,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [value, order, motion]);
  return (
    <Animated.View
      style={{
        opacity: value,
        transform: [
          {
            translateY: value.interpolate({
              inputRange: [0, 1],
              outputRange: [7, 0],
            }),
          },
        ],
      }}
    >
      {children}
    </Animated.View>
  );
};

const STEPS = ["hold", "select", "speak"] as const;
type Moment = (typeof STEPS)[number];
export const KeyboardCoach = ({
  motion,
  visible,
}: {
  motion: boolean;
  visible: boolean;
}) => {
  const [index, set] = useState(0);
  const android = Platform.OS === "android";
  const loop = motion && !visible && !android;
  useExternalSyncEffect(() => {
    if (!loop) {
      return undefined;
    }
    const timer = setInterval(() => set((i) => (i + 1) % STEPS.length), 2500);
    return () => clearInterval(timer);
  }, [loop]);
  let steps: readonly Moment[] = STEPS;
  if (visible) {
    steps = ["speak"];
  } else if (android) {
    steps = ["select"];
  } else if (motion) {
    steps = [STEPS[index] ?? "hold"];
  }
  return (
    <View className="flex-row justify-center gap-2" pointerEvents="none">
      {steps.map((step) => (
        <View key={step} className="min-w-0 flex-1">
          <Arrive motion={motion} order={0}>
            <Frame step={step} motion={motion} compact={steps.length > 1} />
          </Arrive>
        </View>
      ))}
    </View>
  );
};

const Frame = ({
  step,
  motion,
  compact,
}: {
  step: Moment;
  motion: boolean;
  compact: boolean;
}) => {
  const t = useTranslations("keyboardDictation");
  const ui = useUiColors();
  const language = displayLanguageName(useLocale());
  const speak = step === "speak";
  const title = {
    hold: t("guideHold"),
    select: t("guideSelect"),
    speak: t("guideTap"),
  }[step];
  const Icon = speak ? DictateIcon : GlobeIcon;
  return (
    <View accessible accessibilityLabel={title} className="gap-2">
      <View className="bg-muted min-h-28 w-full max-w-64 justify-center gap-1 self-center overflow-hidden rounded-xl p-2">
        {speak ? (
          <>
            <MicBar live={false} pulse={motion} marked />
            <Letters compact={compact} />
          </>
        ) : (
          <LowerKeys
            compact={compact}
            marked={step === "hold"}
            pulse={motion}
          />
        )}
        {step === "select" ? (
          <View
            className={
              compact
                ? "bg-card absolute inset-x-1 bottom-9 rounded-xl p-1"
                : "bg-card absolute bottom-9 left-1 w-4/5 rounded-xl p-1"
            }
          >
            <View className="flex-row items-center justify-between p-1">
              <Text className="flex-1" numberOfLines={1} variant="caption">
                {language}
              </Text>
              <CheckIcon color={ui.mutedForeground} size={12} />
            </View>
            <View className="bg-primary rounded-md p-1">
              <Text className="text-primary-foreground">stella</Text>
            </View>
          </View>
        ) : null}
      </View>
      <Text className="text-center" variant={compact ? "caption" : "rowTitle"}>
        {step === "select"
          ? title
          : t.rich(speak ? "guideTapSign" : "guideHoldSign", {
              sign: () => (
                <Icon size={compact ? 14 : 18} color={ui.foreground} />
              ),
            })}
      </Text>
    </View>
  );
};

const Mark = ({
  children,
  marked,
  pulse,
}: React.PropsWithChildren<{ marked: boolean; pulse: boolean }>) => {
  const [opacity] = useState(() => new Animated.Value(1));
  useExternalSyncEffect(() => {
    if (!pulse || !marked) {
      opacity.setValue(1);
      return undefined;
    }
    const cycle = Animated.loop(
      Animated.sequence(
        [0.3, 1].map((toValue) =>
          Animated.timing(opacity, {
            toValue,
            duration: 620,
            useNativeDriver: true,
            isInteraction: false,
          }),
        ),
      ),
    );
    cycle.start();
    return () => cycle.stop();
  }, [marked, pulse, opacity]);
  return (
    <View className="size-10 items-center justify-center">
      {marked ? (
        <Animated.View
          className="border-info absolute inset-0 rounded-full border-2"
          style={{ opacity }}
        />
      ) : null}
      {children}
    </View>
  );
};

const MicBar = ({
  live,
  pulse,
  marked = false,
}: {
  live: boolean;
  pulse: boolean;
  marked?: boolean;
}) => {
  const ui = useUiColors();
  return (
    <View className="flex-row items-center justify-between">
      <Text variant="label">stella</Text>
      <Mark marked={marked} pulse={pulse}>
        <View
          className={
            live
              ? "bg-destructive size-7 items-center justify-center rounded-full"
              : "bg-primary size-7 items-center justify-center rounded-full"
          }
        >
          <DictateIcon size={17} color={ui.primaryForeground} />
        </View>
      </Mark>
    </View>
  );
};

const Letters = ({ compact = false }: { compact?: boolean }) => {
  const [topKeys, middleKeys] = useLetters();
  return (
    <>
      <LetterRow keys={compact ? topKeys.slice(0, 5) : topKeys} />
      <LetterRow keys={compact ? middleKeys.slice(0, 5) : middleKeys} />
    </>
  );
};
const LetterRow = ({ keys }: { keys: string }) => (
  <View className="flex-row gap-1">
    {Array.from(keys).map((key) => (
      <View
        key={key}
        className="bg-background h-6 flex-1 items-center justify-center rounded"
      >
        <Text variant="caption">{key}</Text>
      </View>
    ))}
  </View>
);
const LowerKeys = ({
  compact = false,
  pulse = false,
  marked = false,
}: {
  compact?: boolean;
  pulse?: boolean;
  marked?: boolean;
}) => {
  const ui = useUiColors();
  const t = useTranslations("keyboard");
  const bottomKeys = useLetters()[2];
  return (
    <>
      <LetterRow keys={`⇧${compact ? bottomKeys.slice(0, 3) : bottomKeys}⌫`} />
      <View className="flex-row items-center gap-1">
        <Text variant="caption">123</Text>
        <View className="bg-background h-6 flex-1 items-center justify-center rounded">
          <Text variant="caption">{compact ? "" : t("space")}</Text>
        </View>
        <Text variant="caption">↵</Text>
      </View>
      {Platform.OS === "ios" ? (
        <Mark marked={marked} pulse={pulse}>
          <GlobeIcon size={20} color={ui.foreground} />
        </Mark>
      ) : null}
    </>
  );
};
