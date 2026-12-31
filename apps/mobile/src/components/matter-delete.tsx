import { Suspense, use, useRef, useState } from "react";

import { panic, Result } from "better-result";
import {
  AccessibilityInfo,
  I18nManager,
  useWindowDimensions,
  View,
} from "react-native";
import type { TextInput } from "react-native";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import {
  endingTextPeople,
  joinNames,
} from "@stll/api-contract/ending-text-people";
import type { TextAuthors } from "@stll/api-contract/handler-refusal";
import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { SheetTitle } from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { BackIcon } from "@/components/direction-icons";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { CheckIcon, CopyToClipboardIcon } from "@/icons.gen";
import { CAN_COPY_TEXT, copyText } from "@/native/quick-dictation";
import type { ApiError } from "@/state/api-request";
import type { MatterEndingText } from "@/state/matter-detail";
import { useUiColors } from "@/theme";

/** The longest label of any language stays on one line of a narrow phone. */
const MAX_LABEL_SCALE = 1.8;

/** A long word of a name still fits on one line of the title. */
const MAX_TITLE_SCALE = 2.2;

/** What an open sheet shows above the keyboard, of the screen's height. */
const SHARE_ABOVE_KEYBOARD = 0.55;

/**
 * A line hardly higher than its words: iOS puts a line's spare room above the
 * text, which cuts the lower edge of enlarged words.
 */
const ENLARGED_FIELD = "py-2 text-base leading-snug";

/** The side of an icon button, which a finger needs. */
const COPY_BUTTON = 44;

/** What the title's lines leave for the Copy button's glyph. */
const COPY_ROOM = 34;

type EndingTextRead = Promise<Result<MatterEndingText | null, ApiError>>;

type MatterDeleteProps = {
  matterName: string;
  /** Leads back to the list of actions the person came from, if any. */
  onBack: (() => void) | undefined;
  onCancel: () => void;
  /** `askAgain` is for a refusal: other changes were saved meanwhile. */
  onConfirm: (confirmation: string | undefined, askAgain: () => void) => void;
  /** Asks the server whose unpublished changes would go with the matter. */
  readEndingText: () => EndingTextRead;
  saving: boolean;
  source: AccessTokenSource;
};

/**
 * Deleting the matter: whose unpublished changes go with it, then its name
 * typed to confirm. Nothing comes back, so the action stays off until the
 * server has answered.
 */
export const MatterDelete = ({
  matterName,
  onBack,
  onCancel,
  onConfirm,
  readEndingText,
  saving,
  source,
}: MatterDeleteProps) => {
  const t = useTranslations("matterDelete");
  const actions = useTranslations("matterInfo");
  const common = useTranslations("common");
  const ui = useUiColors();
  const [question, setQuestion] = useState(() => ({
    askedAgain: false,
    read: readEndingText(),
  }));
  const [typed, setTyped] = useState("");
  const { fontScale, height } = useWindowDimensions();
  const whole = useRef<React.ComponentRef<typeof View>>(null);
  const nameToType = asTyped(matterName);
  const named = nameToType !== "" && asTyped(typed) === nameToType;
  const field = useRef<React.ComponentRef<typeof TextInput>>(null);
  return (
    <View className="gap-5" ref={whole}>
      <View className="flex-row items-start gap-1">
        {onBack === undefined ? null : (
          <Button
            accessibilityLabel={t("backToActions")}
            disabled={saving}
            icon={<BackIcon color={ui.foreground} size={20} />}
            onPress={onBack}
            size="icon"
            variant="ghost"
          />
        )}
        <NamedTitle
          // Another name has not been copied yet.
          key={nameToType}
          name={nameToType}
          onCopied={() => {
            // Paste works at once.
            field.current?.focus();
          }}
        />
      </View>
      <View className="gap-2">
        <Text>{common("cannotBeUndone")}</Text>
        <Suspense
          fallback={
            <Text accessibilityLiveRegion="polite">{t("checking")}</Text>
          }
        >
          <EndingTextAnswer
            onRetry={() => {
              setQuestion(({ askedAgain }) => ({
                askedAgain,
                read: readEndingText(),
              }));
            }}
            onShown={() => {
              // Focusing a question that does not fit would scroll its title
              // away; its height is known once the answer stands in it.
              whole.current?.measure((_x, _y, _width, tall) => {
                // A view that is not on the screen says it is 0 tall.
                if (tall > 0 && tall <= height * SHARE_ABOVE_KEYBOARD) {
                  field.current?.focus();
                }
              });
            }}
            read={question.read}
            source={source}
          />
        </Suspense>
      </View>
      <View className="gap-2">
        <Text variant="label">{t("typeName")}</Text>
        <View>
          <Input
            accessibilityLabel={t("typeName")}
            autoCapitalize="none"
            autoCorrect={false}
            className={fontScale > 1 ? ENLARGED_FIELD : ""}
            disabled={saving}
            onChangeText={setTyped}
            ref={field}
            value={typed}
          />
          {typed === "" ? (
            // Not the field's own placeholder: a screen reader has just read
            // the name in the title.
            <View
              aria-hidden
              className="absolute inset-0 justify-center px-3"
              pointerEvents="none"
            >
              <Text className="text-foreground-placeholder" numberOfLines={1}>
                {isolatedText(nameToType)}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
      {question.askedAgain ? (
        <Suspense>
          <ListChanged read={question.read} />
        </Suspense>
      ) : null}
      <DecisionBar
        footer
        cancel={
          <Button
            disabled={saving}
            maxLabelScale={MAX_LABEL_SCALE}
            onPress={onCancel}
            variant="outline"
          >
            {actions("cancel")}
          </Button>
        }
        main={
          <Suspense
            fallback={
              <Button
                accessibilityHint={t("checking")}
                disabled
                maxLabelScale={MAX_LABEL_SCALE}
                variant="destructive"
              >
                {actions("delete")}
              </Button>
            }
          >
            <DeleteButton
              named={named}
              onConfirm={(confirmation) => {
                onConfirm(confirmation, () => {
                  setQuestion({ askedAgain: true, read: readEndingText() });
                });
              }}
              read={question.read}
              saving={saving}
            />
          </Suspense>
        }
      />
    </View>
  );
};

/**
 * A name as the field holds it: one line, without the direction controls of a
 * label it was copied from, or the space a keyboard adds at the end.
 */
const asTyped = (name: string): string =>
  stripDirectionalControls(name)
    .replaceAll(/[\r\n]+/gu, " ")
    .trim();

/** The question with the matter's whole name, and the way to paste it below. */
const NamedTitle = ({
  name,
  onCopied,
}: {
  name: string;
  onCopied: () => void;
}) => {
  const t = useTranslations("matterDelete");
  const outcomes = useTranslations("quickDictation");
  const ui = useUiColors();
  const [outcome, setOutcome] = useState<"copied" | "failed" | null>(null);
  const copy = async () => {
    const written = await Result.tryPromise(async () => await copyText(name));
    if (written.isOk() && written.value) {
      setOutcome("copied");
      onCopied();
      // The focus moves on, so the button's new label would go unread.
      AccessibilityInfo.announceForAccessibilityWithOptions(
        outcomes("copied"),
        { queue: true },
      );
      return;
    }
    setOutcome("failed");
  };
  const [end, setEnd] = useState<{ left: number; middle: number } | null>(null);
  const Icon = outcome === "copied" ? CheckIcon : CopyToClipboardIcon;
  return (
    <View className="shrink grow gap-1">
      {/* The title's lines leave room, so the Copy button fits after any. */}
      <View style={CAN_COPY_TEXT ? { paddingEnd: COPY_ROOM } : undefined}>
        <SheetTitle
          maxFontSizeMultiplier={MAX_TITLE_SCALE}
          onTextLayout={({ nativeEvent }) => {
            const last = nativeEvent.lines.at(-1);
            if (last !== undefined) {
              setEnd({
                // Reading from the right, the room is on the lines' left.
                left: I18nManager.isRTL ? last.x : last.x + last.width,
                middle: last.y + last.height / 2,
              });
            }
          }}
        >
          {t("title", { name: isolatedText(name) })}
        </SheetTitle>
        {CAN_COPY_TEXT ? (
          <View
            pointerEvents="box-none"
            style={{
              // The place is measured from the left in either direction.
              direction: "ltr",
              flexDirection: "row",
              left: 0,
              opacity: end === null ? 0 : 1,
              position: "absolute",
              right: 0,
              top: (end?.middle ?? 0) - COPY_BUTTON / 2,
            }}
          >
            <Button
              style={{
                marginStart: (end?.left ?? 0) + (COPY_ROOM - COPY_BUTTON) / 2,
              }}
              accessibilityLabel={
                outcome === "copied" ? outcomes("copied") : t("copyName")
              }
              icon={<Icon color={ui.mutedForeground} size={18} />}
              onPress={copy}
              size="icon"
              variant="ghost"
            />
          </View>
        ) : null}
      </View>
      {outcome === "failed" ? (
        <Text accessibilityLiveRegion="polite" variant="error">
          {outcomes("copyFailed")}
        </Text>
      ) : null}
    </View>
  );
};

const EndingTextAnswer = ({
  onRetry,
  onShown,
  read,
  source,
}: {
  onRetry: () => void;
  /** The first answer, or its failure, is on the screen. */
  onShown: () => void;
  read: EndingTextRead;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterDelete");
  const actions = useTranslations("matterInfo");
  const { end } = useSession();
  const answer = use(read);
  const isSignedOut =
    Result.isError(answer) && answer.error._tag === "SignedOutError";
  useMountEffect(() => {
    if (!isSignedOut) {
      onShown();
    }
  });
  if (isSignedOut) {
    end(source);
    return null;
  }
  if (Result.isError(answer)) {
    return (
      <View
        accessibilityLiveRegion="polite"
        className="flex-row flex-wrap items-center gap-2"
      >
        <Text className="shrink" variant="error">
          {t("checkFailed")}
        </Text>
        <Button
          accessibilityHint={t("checkFailed")}
          onPress={onRetry}
          size="sm"
          variant="outline"
        >
          {actions("retry")}
        </Button>
      </View>
    );
  }
  return answer.value === null ? null : (
    <EndingPeople lost={answer.value.lost} />
  );
};

/** One line, however many people it is about. */
const EndingPeople = ({ lost }: { lost: TextAuthors }) => {
  const t = useTranslations("matterDelete");
  const [unfolded, setUnfolded] = useState(false);
  const people = endingTextPeople(lost, { unfolded });
  if (people === null) {
    return null;
  }
  switch (people.type) {
    case "own":
      return <Text accessibilityLiveRegion="polite">{t("own")}</Text>;
    case "unnamed":
      return (
        <Text accessibilityLiveRegion="polite">
          {t("unnamed", { count: people.count })}
        </Text>
      );
    case "people": {
      const names = joinNames(
        [
          ...(people.own ? [t("yours")] : []),
          ...people.names.map((name) => isolatedText(name)),
        ],
        (before, name) => t("nextName", { names: before, name }),
      );
      if (people.more === 0) {
        return (
          <Text accessibilityLiveRegion="polite">{t("people", { names })}</Text>
        );
      }
      return (
        // A few words inside a line are too small to press: all of it unfolds.
        <Text
          accessibilityLiveRegion="polite"
          {...(people.canUnfold
            ? {
                accessibilityRole: "button",
                accessibilityState: { expanded: false },
                onPress: () => setUnfolded(true),
              }
            : {})}
        >
          {t.rich("peopleAndMore", {
            names,
            count: people.more,
            more: (words) => (
              <Text className={people.canUnfold ? "underline" : ""}>
                {words}
              </Text>
            ),
          })}
        </Text>
      );
    }
    default:
      people satisfies never;
      return panic("Unhandled kind of people");
  }
};

/** Why the matter is still there; a failed check says so itself. */
const ListChanged = ({ read }: { read: EndingTextRead }) => {
  const t = useTranslations("matterDelete");
  const answer = use(read);
  const isAnswered = Result.isOk(answer);
  const words = t(
    isAnswered && answer.value === null ? "changedToNobody" : "changed",
  );
  useExternalSyncEffect(() => {
    if (isAnswered) {
      // The focus is elsewhere, so the new line would go unread.
      AccessibilityInfo.announceForAccessibilityWithOptions(words, {
        queue: true,
      });
    }
    // Each refusal is told, also when it is told in the same words.
  }, [isAnswered, read, words]);
  if (!isAnswered) {
    return null;
  }
  return (
    <View className="flex-row items-start gap-2">
      <View className="bg-warning mt-2 size-2 rounded-full" />
      <Text className="shrink">{words}</Text>
    </View>
  );
};

const DeleteButton = ({
  named,
  onConfirm,
  read,
  saving,
}: {
  named: boolean;
  onConfirm: (confirmation: string | undefined) => void;
  read: EndingTextRead;
  saving: boolean;
}) => {
  const t = useTranslations("matterDelete");
  const actions = useTranslations("matterInfo");
  const answer = use(read);
  const checkFailed = Result.isError(answer);
  return (
    <Button
      accessibilityHint={checkFailed ? t("checkFailed") : undefined}
      disabled={saving || checkFailed || !named}
      loading={saving}
      maxLabelScale={MAX_LABEL_SCALE}
      onPress={() => {
        if (Result.isOk(answer)) {
          onConfirm(answer.value?.confirmation);
        }
      }}
      variant="destructive"
    >
      {actions("delete")}
    </Button>
  );
};
