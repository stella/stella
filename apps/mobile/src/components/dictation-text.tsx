import { useRef, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { useNavigation, usePreventRemove, useRouter } from "expo-router";
import {
  Alert,
  ScrollView,
  Share,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { DESKTOP_DICTATION_CLEANUP_STYLES } from "@stll/api-contract/desktop-dictation-cleanup";
import { blocksToText, parseCleanedMarkdown } from "@stll/transcript/cleanup";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { ChoiceMenu } from "@/components/choice-menu";
import DictationEditor from "@/components/dictation-editor.dom";
import { DictationMoreSheet } from "@/components/dictation-more-sheet";
import {
  KeyboardAvoidingPane,
  useKeyboardShown,
} from "@/components/keyboard-avoiding-pane";
import { RememberFixBar } from "@/components/remember-fix-bar";
import { useDictationExport } from "@/components/use-dictation-export";
import { STYLE_LABELS, useTextCleanup } from "@/components/use-text-cleanup";
import type { AccessTokenSource } from "@/connection/session";
import { EllipsisIcon } from "@/icons.gen";
import { copyText } from "@/native/quick-dictation";
import type { Dictated } from "@/state/dictation";
import { useUiColors } from "@/theme";

const VERSIONS = ["polished", "raw"] as const;
type Version = (typeof VERSIONS)[number];

const useDraftDismissal = ({
  source,
  edited,
  busy,
}: {
  source: AccessTokenSource;
  edited: boolean;
  busy: boolean;
}) => {
  const navigation = useNavigation();
  const chat = useTranslations("chat");
  const scan = useTranslations("scan");
  const sending = useRef(false);
  const [leaving, setLeaving] = useState(false);
  usePreventRemove(!leaving && (edited || busy), ({ repeat }) => {
    const leave = () => {
      setLeaving(true);
      repeat();
    };
    // A completed matter upload dismisses both sheets together.
    if (
      sending.current ||
      !navigation.isFocused() ||
      source.session() === undefined
    ) {
      leave();
      return;
    }
    if (busy) {
      return;
    }
    Alert.alert(chat("dictationDiscardTitle"), undefined, [
      { style: "cancel", text: scan("keepEditing") },
      {
        style: "destructive",
        text: chat("dictationDiscard"),
        onPress: leave,
      },
    ]);
  });

  return () => {
    sending.current = true;
  };
};

/** The cleaned-up text as stella wrote it, and as the person left it. */
type Cleaned = {
  readonly base: string;
  readonly text: string;
  /** Counts the cleanups: each one opens the editor anew. */
  readonly revision: number;
};

/** The dictation as it stands: what was heard, and its cleaned-up text. */
const draftsOf = ({ raw, text }: Pick<Dictated, "raw" | "text">) =>
  raw === undefined || raw === text
    ? { raw: text, cleaned: null }
    : { raw, cleaned: { base: text, text, revision: 0 } satisfies Cleaned };

/** Past this text size two words no longer fit side by side on a phone. */
const STACK_FROM_SCALE = 1.5;

type ExportError = "shareFailed" | "copyFailed";

/** The one thing to say went wrong, the first that did. */
const problemOf = ({
  cleanupFailed,
  exportError,
  failed,
}: {
  cleanupFailed: boolean;
  exportError: ExportError | undefined;
  /** A file could not be made. */
  failed: boolean;
}) => {
  if (cleanupFailed) {
    return "cleanupFailed";
  }
  return failed ? "saveFailed" : exportError;
};

/**
 * The dictated text to read over, and where it can go. A cleaned-up text
 * opens in the editor the desktop uses, beside the transcript it was made
 * from; Copy, a matter, a chat or a file take whichever is shown.
 */
export const DictationText = ({
  initial,
  source,
}: {
  source: AccessTokenSource;
  initial: Pick<Dictated, "text" | "raw">;
}) => {
  const t = useTranslations("quickDictation");
  const scan = useTranslations("scan");
  const tabs = useTranslations("tabs");
  const settings = useTranslations("settings");
  const chat = useTranslations("chat");
  const scheme = useColorScheme();
  const ui = useUiColors();
  const insets = useSafeAreaInsets();
  const typing = useKeyboardShown();
  const { fontScale } = useWindowDimensions();
  const router = useRouter();
  const [opened] = useState(() => draftsOf(initial));
  const [raw, setRaw] = useState(opened.raw);
  const [cleaned, setCleaned] = useState<Cleaned | null>(opened.cleaned);
  const [version, setVersion] = useState<Version>("polished");
  const shown = cleaned !== null && version === "polished" ? cleaned : null;
  const text = shown?.text ?? raw;
  const [copied, setCopied] = useState<string>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [exportError, setExportError] = useState<ExportError>();
  const [copying, startCopying] = useTransition();
  const {
    cleaning,
    cleanupFailed,
    forgetFailure,
    offerCleanup,
    restyle,
    style,
  } = useTextCleanup({
    edited: cleaned !== null && cleaned.text !== cleaned.base,
    onCleaned: (result) => {
      setVersion("polished");
      setCleaned((last) => ({
        base: result,
        text: result,
        revision: (last?.revision ?? 0) + 1,
      }));
    },
    source,
    transcript: raw,
  });
  // What a plain-text place takes: the words, without their formatting marks.
  const plain =
    shown === null ? raw : blocksToText(parseCleanedMarkdown(shown.text));
  const { exportFile, failed, preparing } = useDictationExport({ plain, text });
  const empty = text.trim() === "" || cleaning || preparing;

  const markSending = useDraftDismissal({
    source,
    edited:
      raw !== opened.raw || (cleaned?.text ?? "") !== (cleaned?.base ?? ""),
    busy: cleaning || preparing,
  });

  const sendToChat = () => {
    markSending();
    router.replace({
      pathname: "/thread/[threadId]",
      params: {
        dictated: text.trim(),
        fresh: "1",
        threadId: randomUUID(),
        title: chat("newChat"),
      },
    });
  };

  const copy = () => {
    startCopying(async () => {
      const done = await Result.tryPromise(
        async () => await copyText(plain.trim()),
      );
      if (done.isOk() && done.value) {
        setCopied(text);
        setExportError(undefined);
      } else {
        setExportError("copyFailed");
      }
    });
  };

  const share = () => {
    setExportError(undefined);
    startCopying(async () => {
      const shared = await Result.tryPromise(
        async () => await Share.share({ message: plain }),
      );
      if (shared.isErr()) {
        setExportError("shareFailed");
      }
    });
  };

  const problem = problemOf({ cleanupFailed, exportError, failed });

  return (
    <KeyboardAvoidingPane>
      <View className="bg-background flex-1">
        <View className="gap-2 px-5 pt-3">
          {cleaned === null ? null : (
            <View
              className={`bg-muted gap-1 rounded-xl p-1 ${fontScale > STACK_FROM_SCALE ? "" : "flex-row"}`}
            >
              {VERSIONS.map((choice) => (
                <Button
                  accessibilityRole="tab"
                  accessibilityState={{ selected: version === choice }}
                  className={`${version === choice ? "bg-background" : ""} ${fontScale > STACK_FROM_SCALE ? "" : "flex-1"}`}
                  disabled={cleaning || preparing}
                  key={choice}
                  onPress={() => {
                    setVersion(choice);
                    setExportError(undefined);
                  }}
                  variant={version === choice ? "outline" : "ghost"}
                >
                  {choice === "raw" ? t("transcript") : t("cleaned")}
                </Button>
              ))}
            </View>
          )}
          <View className="min-h-9 flex-row items-center">
            {cleaned === null ? (
              <Button
                disabled={empty}
                loading={cleaning}
                onPress={offerCleanup}
                size="sm"
                variant="outline"
              >
                {settings("dictationCleanup")}
              </Button>
            ) : null}
            {shown !== null && style !== undefined ? (
              <ChoiceMenu
                onChange={restyle}
                options={DESKTOP_DICTATION_CLEANUP_STYLES.map((value) => ({
                  label: settings(STYLE_LABELS[value]),
                  value,
                }))}
                title={settings("dictationStyle")}
                value={style}
                valueLabel={cleaning ? t("cleaning") : undefined}
              />
            ) : null}
          </View>
        </View>
        {shown === null ? (
          <ScrollView
            className="flex-1 px-5"
            contentContainerClassName="grow"
            keyboardShouldPersistTaps="handled"
          >
            <Textarea
              accessibilityLabel={t("text")}
              className="grow"
              editable={!cleaning && !preparing}
              onChangeText={(next) => {
                setRaw(next);
                forgetFailure();
                setExportError(undefined);
              }}
              style={{ textAlignVertical: "top" }}
              value={raw}
            />
          </ScrollView>
        ) : (
          <DictationEditor
            appearance={scheme === "dark" ? "dark" : "light"}
            dom={{
              automaticallyAdjustContentInsets: false,
              contentInsetAdjustmentBehavior: "never",
              style: { flex: 1 },
            }}
            key={shown.revision}
            label={t("text")}
            markdown={shown.base}
            onChange={async (next) => {
              setCleaned((last) =>
                last === null ? null : { ...last, text: next },
              );
              setExportError(undefined);
              await Promise.resolve();
            }}
            textScale={fontScale}
          />
        )}
        <View
          className="border-border gap-2 border-t px-5 pt-3"
          style={{ paddingBottom: typing ? 12 : Math.max(insets.bottom, 12) }}
        >
          {/* Below the text, which so stays where it is being corrected. */}
          {shown === null ? null : (
            <RememberFixBar
              base={shown.base}
              edited={shown.text}
              key={shown.revision}
              source={source}
            />
          )}
          {problem === undefined ? null : (
            <Text accessibilityLiveRegion="polite" variant="error">
              {t(problem)}
            </Text>
          )}
          {/* The main action stands last, at the trailing edge. While the
            person types, the text has the room. */}
          <View className={typing ? "hidden" : "flex-row flex-wrap gap-2"}>
            <Button
              accessibilityLabel={tabs("more")}
              disabled={empty}
              icon={<EllipsisIcon color={ui.foreground} size={20} />}
              onPress={() => {
                setMoreOpen(true);
              }}
              size="icon"
              variant="outline"
            />
            <Button
              className="grow px-3"
              disabled={empty}
              onPress={() => {
                exportFile("matter");
              }}
              variant="outline"
            >
              {scan("saveTitle")}
            </Button>
            <Button
              className="grow px-3"
              disabled={empty || copying}
              onPress={copy}
            >
              {copied === text ? t("copied") : t("copy")}
            </Button>
          </View>
        </View>
        <DictationMoreSheet
          onClose={() => {
            setMoreOpen(false);
          }}
          onFile={exportFile}
          onSendToChat={sendToChat}
          onShare={share}
          open={moreOpen}
        />
      </View>
    </KeyboardAvoidingPane>
  );
};
