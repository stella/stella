import { useRef, useState, useTransition } from "react";
import type { ComponentType } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { useNavigation, usePreventRemove, useRouter } from "expo-router";
import {
  Alert,
  ScrollView,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { DESKTOP_DICTATION_CLEANUP_STYLES } from "@stll/api-contract/desktop-dictation-cleanup";
import { blocksToText, parseCleanedMarkdown } from "@stll/transcript/cleanup";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { ChoiceMenu } from "@/components/choice-menu";
import DictationEditor from "@/components/dictation-editor.dom";
import type { DictationEditorProps } from "@/components/dictation-editor.dom";
import { DictationMoreSheet } from "@/components/dictation-more-sheet";
import { useKeptDictations } from "@/components/kept-dictations";
import {
  KeyboardAvoidingPane,
  useKeyboardShown,
} from "@/components/keyboard-avoiding-pane";
import { RememberFixBar } from "@/components/remember-fix-bar";
import { shareOut } from "@/components/share-out";
import { useDictationExport } from "@/components/use-dictation-export";
import { STYLE_LABELS, useTextCleanup } from "@/components/use-text-cleanup";
import type { AccessTokenSource } from "@/connection/session";
import { EllipsisIcon } from "@/icons.gen";
import { copyText } from "@/native/quick-dictation";
import type { Dictated } from "@/state/dictation";
import {
  leavesEditsBehind,
  losesText,
  shownText,
} from "@/state/dictation-draft";
import type { Cleaned, DictationDraft } from "@/state/dictation-draft";
import { useUiColors } from "@/theme";

const VERSIONS = ["polished", "raw"] as const satisfies readonly Version[];
type Version = DictationDraft["version"];

const useDraftDismissal = ({
  keptId,
  source,
  unsaved,
  busy,
}: {
  /** The kept dictation the text came from. */
  keptId: string | undefined;
  source: AccessTokenSource;
  /** Leaving would lose the text, or a correction to it. */
  unsaved: boolean;
  busy: boolean;
}) => {
  const kept = useKeptDictations();
  // Signing out from under the screen would lose it just as well.
  const inHand = unsaved || busy;
  useExternalSyncEffect(
    () => (inHand ? kept?.hold(keptId) : undefined),
    [inHand, kept, keptId],
  );
  useExternalSyncEffect(
    () => (keptId === undefined ? undefined : kept?.showing(keptId)),
    [kept, keptId],
  );
  /** The text is somewhere else, or not wanted: the phone need not keep it. */
  const letGo = () => {
    if (keptId !== undefined) {
      kept?.discard(keptId);
    }
  };
  const navigation = useNavigation();
  const chat = useTranslations("chat");
  const sending = useRef(false);
  const [leaving, setLeaving] = useState(false);
  usePreventRemove(!leaving && (unsaved || busy), ({ repeat }) => {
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
      { style: "cancel", text: chat("dictationBack") },
      {
        style: "destructive",
        text: chat("dictationDiscard"),
        onPress: () => {
          letGo();
          leave();
        },
      },
    ]);
  });

  return {
    /** The chat takes it over, and lets go once its draft is written. */
    handOn: () => {
      if (keptId !== undefined) {
        kept?.handOn(keptId);
      }
    },
    letGo,
    markSending: () => {
      sending.current = true;
    },
  };
};

/**
 * For a place that takes the text shown and closes the screen: asks first
 * when that loses the person's corrections to the other version.
 */
const useTakeShown = (draft: DictationDraft) => {
  const t = useTranslations("quickDictation");
  const link = useTranslations("link");
  return (action: string, go: () => void) => {
    if (!leavesEditsBehind(draft)) {
      go();
      return;
    }
    Alert.alert(action, t("otherVersionLost"), [
      { style: "cancel", text: link("cancel") },
      { text: action, onPress: go },
    ]);
  };
};

/** The dictation as it stands: what was heard, and its cleaned-up text. */
const draftsOf = ({
  raw,
  text,
}: Pick<Dictated, "raw" | "text">): Pick<DictationDraft, "raw" | "cleaned"> =>
  raw === undefined || raw === text
    ? { raw: text, cleaned: null }
    : { raw, cleaned: { base: text, from: raw, text, revision: 0 } };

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
  Editor = DictationEditor,
  initial,
  source,
}: {
  /** What the cleaned-up text is corrected in. */
  Editor?: ComponentType<DictationEditorProps>;
  source: AccessTokenSource;
  initial: Pick<Dictated, "text" | "raw" | "keptId">;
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
  const [taken, setTaken] = useState<readonly string[]>([]);
  const draft = { heard: opened.raw, raw, cleaned, version, taken };
  const text = shownText(draft);
  const takeWhole = () => {
    setTaken((earlier) => [...earlier, text]);
    if (!leavesEditsBehind(draft)) {
      letGo();
    }
  };
  const [copied, setCopied] = useState<string>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [exportError, setExportError] = useState<ExportError>();
  const [copying, startCopying] = useTransition();
  // What a plain-text place takes: the words, without their formatting marks.
  const plain =
    shown === null ? raw : blocksToText(parseCleanedMarkdown(shown.text));
  const { exportFile, failed, preparing } = useDictationExport({
    keptId: initial.keptId,
    onShared: () => {
      takeWhole();
    },
    plain,
    text,
  });
  const {
    cleaning,
    cleanupFailed,
    forgetFailure,
    offerCleanup,
    restyle,
    style,
  } = useTextCleanup({
    disabled: preparing,
    edited: cleaned !== null && cleaned.text !== cleaned.base,
    onCleaned: (result) => {
      setVersion("polished");
      setCleaned((last) => ({
        base: result,
        from: raw,
        text: result,
        revision: (last?.revision ?? 0) + 1,
      }));
    },
    source,
    transcript: raw,
  });
  const empty = text.trim() === "" || cleaning || preparing;

  const { handOn, letGo, markSending } = useDraftDismissal({
    keptId: initial.keptId,
    source,
    unsaved: losesText(draft),
    busy: cleaning || preparing,
  });

  const takeShown = useTakeShown(draft);

  const sendToChat = () => {
    markSending();
    handOn();
    router.replace({
      pathname: "/thread/[threadId]",
      params: {
        dictated: text.trim(),
        fresh: "1",
        ...(initial.keptId === undefined ? {} : { keptId: initial.keptId }),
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
        takeWhole();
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
        async () => await shareOut({ message: plain }),
      );
      if (shared.isErr()) {
        setExportError("shareFailed");
      } else if (shared.value) {
        takeWhole();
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
                disabled={cleaning || preparing}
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
        <View className="flex-1">
          {cleaned === null ? null : (
            // One web view for as long as the screen stands. Behind the
            // transcript it keeps its place and is only out of sight:
            // without a layout the system takes it down, text and all.
            <View
              accessibilityElementsHidden={shown === null}
              className="absolute inset-0"
              importantForAccessibility={
                shown === null ? "no-hide-descendants" : "auto"
              }
              pointerEvents={shown === null ? "none" : "auto"}
              style={{ opacity: shown === null ? 0 : 1 }}
            >
              <Editor
                appearance={scheme === "dark" ? "dark" : "light"}
                dom={{
                  automaticallyAdjustContentInsets: false,
                  contentInsetAdjustmentBehavior: "never",
                  style: { flex: 1 },
                }}
                label={t("text")}
                onChange={async (next) => {
                  setCleaned((last) =>
                    last === null ? null : { ...last, text: next },
                  );
                  setExportError(undefined);
                  await Promise.resolve();
                }}
                readMarkdown={async () => await Promise.resolve(cleaned.text)}
                readOnly={cleaning || preparing}
                revision={cleaned.revision}
                textScale={fontScale}
              />
            </View>
          )}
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
          ) : null}
        </View>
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
                takeShown(scan("saveTitle"), () => {
                  exportFile("matter");
                });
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
          onSendToChat={() => {
            takeShown(t("sendToChat"), sendToChat);
          }}
          onShare={share}
          open={moreOpen}
        />
      </View>
    </KeyboardAvoidingPane>
  );
};
