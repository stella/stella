import {
  Suspense,
  use,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import { panic, Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { useNavigation, usePreventRemove, useRouter } from "expo-router";
import { Alert, ScrollView, Share, View } from "react-native";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";
import { Textarea } from "@stll/ui/textarea";

import { DictateButton } from "@/components/dictate-button";
import { EmptyCard, screenStyles } from "@/components/empty-state-screen";
import { useKeptDictations } from "@/components/kept-dictations";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { RetryButton } from "@/components/retry-button";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import {
  copyText,
  discardQuickDictation,
  takeQuickDictation,
} from "@/native/quick-dictation";
import { isOffline, subscribeConnectivity } from "@/state/connectivity";
import { cleanUpDictation } from "@/state/dictation";
import type { Dictated } from "@/state/dictation";
import type { KeptRefusal } from "@/state/dictation-kept";
import { readLearnedFixes } from "@/state/dictation-learned";
import {
  chosenModelId,
  readDictationChoice,
} from "@/state/dictation-preferences";
import { UPLOAD_ORIGIN } from "@/state/document-upload";
import type { FinishedPiece, KeptDictations } from "@/state/kept-dictations";
import { readLocalFile } from "@/state/local-file";
import {
  dictationDocument,
  transcribeQuickDictation,
} from "@/state/quick-dictation";
import type {
  DictationFormat,
  QuickDictationText,
} from "@/state/quick-dictation";

/**
 * Review a new recording or one handed off by the Action Button, Siri,
 * Shortcuts or Control Center. Both paths give the person text to read over and
 * correct, then save to a matter as a document, start a conversation with,
 * or copy. The recording is deleted once it is transcribed; one that could
 * not be is kept with the composer's dictations until it is.
 */
const DictationScreen = () => {
  const { state } = useSession();
  const [attempt, setAttempt] = useState(0);
  const settings = useTranslations("settings");
  return (
    <>
      <LinkedScreenHeader
        presentation="modal"
        title={settings("dictationTitle")}
      />
      {state.status === "signed-in" ? (
        <DictationLoader
          key={attempt}
          onRetry={() => {
            setAttempt((count) => count + 1);
          }}
          source={state.source}
        />
      ) : null}
    </>
  );
};

/**
 * What the sheet found: a dictation's text, or none waiting; or, as a piece
 * could not be transcribed, the dictation kept with the composer's, or,
 * when the phone could not keep it, failed for a retry here.
 */
type Reading =
  | Exclude<QuickDictationText, { type: "failed" }>
  | { readonly type: "none" }
  | {
      readonly type: "kept";
      readonly refused: boolean;
      readonly refusedFor: KeptRefusal | null;
    }
  | { readonly type: "failed"; readonly signedOut: boolean };

const DictationLoader = ({
  onRetry,
  source,
}: {
  onRetry: () => void;
  source: AccessTokenSource;
}) => {
  const locale = useLocale();
  const kept = useKeptDictations();
  const [reader] = useState(randomUUID);
  const [reading] = useState(
    async () => await readDictation({ reader, source, locale, kept }),
  );
  return (
    <Suspense fallback={<Transcribing />}>
      <LoadedDictation
        reader={reader}
        onRetry={onRetry}
        reading={reading}
        source={source}
      />
    </Suspense>
  );
};

const Transcribing = () => {
  const chat = useTranslations("chat");
  return (
    <View
      className="bg-background flex-1 items-center gap-3"
      style={screenStyles.content}
    >
      <Loader />
      <Text variant="caption">{chat("dictationTranscribing")}</Text>
    </View>
  );
};

const LoadedDictation = ({
  reader,
  onRetry,
  reading,
  source,
}: {
  onRetry: () => void;
  reader: string;
  reading: Promise<Reading>;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("quickDictation");
  const { end } = useSession();
  const read = use(reading);
  const chat = useTranslations("chat");
  const [leaving, setLeaving] = useState(false);
  const [recorded, setRecorded] = useState<Dictated>();
  const review =
    recorded === undefined ? read : ({ type: "text", ...recorded } as const);

  useExternalSyncEffect(() => {
    if (read.type === "failed" && read.signedOut) {
      end(source);
    }
  }, [end, read, source]);

  // A transcription can outlive its sheet. Only a committed editor has
  // received the text, so a sheet closed during transcription leaves the
  // recording available for the next open.
  useExternalSyncEffect(() => {
    if (read.type === "text") {
      void discardQuickDictation(reader).catch(() => {
        Alert.alert(t("discardFailed"));
      });
    }
  }, [t, read, reader]);

  usePreventRemove(
    !leaving && read.type === "failed" && !read.signedOut,
    ({ repeat }) => {
      if (source.session() === undefined) {
        setLeaving(true);
        repeat();
        return;
      }
      Alert.alert(
        chat("dictationDiscardTitle"),
        chat("dictationDiscardMessage"),
        [
          { style: "cancel", text: chat("dictationKeep") },
          {
            style: "destructive",
            text: chat("dictationDiscard"),
            onPress: () => {
              void discardQuickDictation(reader)
                .then(() => {
                  setLeaving(true);
                  return repeat();
                })
                .catch(() => {
                  Alert.alert(t("discardFailed"));
                });
            },
          },
        ],
      );
    },
  );

  return review.type === "text" ? (
    <DictationText initial={review} source={source} />
  ) : (
    <View className="bg-background flex-1" style={screenStyles.content}>
      <NoText onText={setRecorded} onRetry={onRetry} read={review} />
    </View>
  );
};

/** Why there is no text to read over. */
const NoText = ({
  onText,
  onRetry,
  read,
}: {
  onRetry: () => void;
  onText: (dictated: Dictated) => void;
  read: Exclude<Reading, { type: "text" }>;
}) => {
  const t = useTranslations("quickDictation");
  const chat = useTranslations("chat");
  const settings = useTranslations("settings");
  const offline = useSyncExternalStore(subscribeConnectivity, isOffline);
  switch (read.type) {
    case "none":
      return (
        <View className="flex-1 justify-center">
          <DictateButton
            field="document"
            onText={onText}
            recordLabel={t("record")}
          />
        </View>
      );
    case "silent":
      return (
        <EmptyCard
          description={chat("dictationSilent")}
          title={t("noneTitle")}
        />
      );
    case "kept":
      return (
        <EmptyCard
          description={chat(keptMessage(read, offline))}
          title={settings("dictationTitle")}
        />
      );
    case "failed":
      return (
        <EmptyCard
          description={chat("dictationFailed")}
          title={settings("dictationTitle")}
        >
          <RetryButton label={chat("retry")} onPress={onRetry} />
        </EmptyCard>
      );
    default:
      read satisfies never;
      return panic("Unknown dictation reading");
  }
};

/** What a kept dictation waits for, as the composer says it. */
const keptMessage = (
  { refused, refusedFor }: Extract<Reading, { type: "kept" }>,
  offline: boolean,
) => {
  switch (refusedFor) {
    case "model":
      return "dictationKeptModelWithdrawn";
    case "unanswered":
      return "dictationKeptUnanswered";
    case null:
      if (refused) {
        return "dictationKeptRefused";
      }
      return offline ? "dictationKept" : "dictationKeptRetrying";
    default:
      refusedFor satisfies never;
      return panic("A kept dictation waits for no known reason");
  }
};

type DictationFileOptions = {
  extension: DictationFormat;
  contents: string | Uint8Array;
  consume: (file: File) => Promise<"retain" | "discard">;
};

/** Only the matter picker needs the file to outlive the export action. */
const withDictationFile = async ({
  extension,
  contents,
  consume,
}: DictationFileOptions) => {
  const file = new File(Paths.cache, `dictation-${randomUUID()}.${extension}`);
  file.create();
  let lifetime: "retain" | "discard" = "discard";
  try {
    await file.write(contents);
    lifetime = await consume(file);
  } finally {
    if (lifetime === "discard" && file.exists) {
      file.delete();
    }
  }
};

/** The text to read over, and where it can go. */
const VERSIONS = ["raw", "polished"] as const;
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

const DictationText = ({
  initial,
  source,
}: {
  source: AccessTokenSource;
  initial: Pick<Dictated, "text" | "raw">;
}) => {
  const t = useTranslations("quickDictation");
  const scan = useTranslations("scan");
  const link = useTranslations("link");
  const settings = useTranslations("settings");
  const chat = useTranslations("chat");
  const navigation = useNavigation();
  const format = useFormatter();
  const locale = useLocale();
  const { end } = useSession();
  const router = useRouter();
  const [version, setVersion] = useState<Version>("polished");
  const [drafts, setDrafts] = useState({
    raw: initial.raw ?? "",
    polished: initial.text,
  });
  const text = drafts[version];
  const [copied, setCopied] = useState<string>();
  const [exportError, setExportError] = useState<
    "shareFailed" | "copyFailed"
  >();
  const [cleaning, startCleaning] = useTransition();
  const [cleanupFailed, setCleanupFailed] = useState(false);
  const [preparing, startPreparing] = useTransition();
  const [copying, startCopying] = useTransition();
  const [failed, setFailed] = useState(false);
  const [spokenAt] = useState(epochMilliseconds);
  const prepared = useRef<File | null>(null);
  const empty = text.trim() === "" || cleaning || preparing;

  const markSending = useDraftDismissal({
    source,
    edited:
      drafts.raw !== (initial.raw ?? "") || drafts.polished !== initial.text,
    busy: cleaning || preparing,
  });

  useMountEffect(() => () => {
    const file = prepared.current;
    prepared.current = null;
    if (file?.exists === true) {
      file.delete();
    }
  });

  const cleanDraft = () => {
    startCleaning(async () => {
      setCleanupFailed(false);
      const session = source.session();
      if (session === undefined) {
        end(source);
        return;
      }
      const choice = await readDictationChoice(deviceAccountStore, session);
      if (choice.isErr()) {
        setCleanupFailed(true);
        return;
      }
      const result = await cleanUpDictation({
        fetch,
        source,
        locale,
        transcript: text,
        appKind: "document",
        style: choice.value.style,
        translateTo: choice.value.translateTo,
        customInstructions: choice.value.cleanupInstructions,
        cleanupModel: choice.value.cleanupModel,
      });
      if (result.isErr()) {
        if (result.error._tag === "SignedOutError") {
          end(source);
        }
        setCleanupFailed(true);
        return;
      }
      if (result.value === "") {
        setCleanupFailed(true);
        return;
      }
      setDrafts((existing) =>
        existing.polished === text
          ? { ...existing, polished: result.value }
          : existing,
      );
    });
  };

  const polish = () => {
    Alert.alert(
      settings("dictationCleanup"),
      [settings("dictationCleanupHint"), settings("cleanupPrivacy")].join(" "),
      [
        { text: link("cancel"), style: "cancel" },
        { text: settings("dictationCleanup"), onPress: cleanDraft },
      ],
    );
  };

  const exportFile = (destination: "matter" | DictationFormat) => {
    setFailed(false);
    setExportError(undefined);
    startPreparing(async () => {
      const extension = destination === "matter" ? "docx" : destination;
      const outcome = await Result.tryPromise(async () => {
        const built = await dictationDocument(text, extension);
        if (built.isErr()) {
          setFailed(true);
          return;
        }
        const document = built.value;
        await withDictationFile({
          extension,
          contents: document.contents,
          consume: async (file) => {
            if (!navigation.isFocused()) {
              return "discard";
            }
            if (destination !== "matter") {
              await Share.share({ url: file.uri });
              return "discard";
            }
            const facts = await readLocalFile(fetch, file.uri);
            if (facts.isErr()) {
              setFailed(true);
              return "discard";
            }
            if (!navigation.isFocused()) {
              return "discard";
            }
            const title = t("documentName", {
              when: format.dateTime(spokenAt, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            });
            router.push({
              pathname: "/scan/save",
              params: {
                mimeType: document.mimeType,
                name: `${title}.${extension}`,
                origin: UPLOAD_ORIGIN.dictation,
                sha256Hex: facts.value.sha256Hex,
                size: String(facts.value.size),
                uri: file.uri,
              },
            });
            const previous = prepared.current;
            if (previous?.exists === true) {
              previous.delete();
            }
            prepared.current = file;
            return "retain";
          },
        });
      });
      if (outcome.isErr()) {
        setFailed(true);
      }
    });
  };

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
        async () => await copyText(text.trim()),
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
    startPreparing(async () => {
      const shared = await Result.tryPromise(
        async () => await Share.share({ message: text }),
      );
      if (shared.isErr()) {
        setExportError("shareFailed");
      }
    });
  };

  const exportText = () => {
    Alert.alert(t("export"), undefined, [
      { text: t("saveDocx"), onPress: () => exportFile("docx") },
      { text: t("exportText"), onPress: () => exportFile("txt") },
      { text: t("exportMarkdown"), onPress: () => exportFile("md") },
      { text: link("share"), onPress: share },
      { text: link("cancel"), style: "cancel" },
    ]);
  };

  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      alwaysBounceVertical={false}
      className="bg-background flex-1"
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
    >
      {initial.raw === undefined ? null : (
        <View className="bg-muted flex-row gap-1 rounded-xl p-1">
          {VERSIONS.map((choice) => (
            <Button
              accessibilityRole="tab"
              accessibilityState={{ selected: version === choice }}
              className="flex-1"
              disabled={cleaning || preparing}
              key={choice}
              onPress={() => {
                setVersion(choice);
                setExportError(undefined);
              }}
              variant={version === choice ? "outline" : "ghost"}
            >
              {choice === "raw" ? t("raw") : settings("dictationStylePolished")}
            </Button>
          ))}
        </View>
      )}
      <Textarea
        editable={!cleaning && !preparing}
        key={version}
        style={{ minHeight: 224, textAlignVertical: "top" }}
        accessibilityLabel={t("text")}
        onChangeText={(next) => {
          setDrafts((existing) => ({ ...existing, [version]: next }));
          setCleanupFailed(false);
          setExportError(undefined);
        }}
        value={text}
      />
      {version === "polished" ? (
        <Button
          disabled={empty}
          loading={cleaning}
          onPress={polish}
          variant="ghost"
        >
          {settings("dictationCleanup")}
        </Button>
      ) : null}
      {cleanupFailed && version === "polished" ? (
        <Text variant="error">{t("cleanupFailed")}</Text>
      ) : null}
      {failed ? <Text variant="caption">{t("saveFailed")}</Text> : null}
      <View className="gap-2">
        <Button disabled={empty} onPress={() => exportFile("matter")}>
          {scan("saveTitle")}
        </Button>
        <Button disabled={empty} onPress={sendToChat} variant="outline">
          {t("sendToChat")}
        </Button>
        <View className="flex-row gap-2">
          <Button
            className="flex-1"
            disabled={empty || copying}
            onPress={copy}
            variant="outline"
          >
            {copied === text ? t("copied") : t("copy")}
          </Button>
          <Button
            className="flex-1"
            disabled={empty}
            onPress={exportText}
            variant="outline"
          >
            {t("export")}
          </Button>
        </View>
        {exportError === undefined ? null : (
          <Text variant="error">{t(exportError)}</Text>
        )}
      </View>
    </ScrollView>
  );
};

/**
 * Takes the finished dictation from the native side and transcribes it with
 * the person's choices on this phone. Its recording is deleted once it is
 * transcribed, or heard to be silent. One with a piece not transcribed goes
 * to the composer's kept dictations, retried as the phone comes online and
 * offered for pasting into a conversation once transcribed; when the phone
 * cannot keep it, it stays here for a retry.
 */
const readDictation = async ({
  reader,
  source,
  locale,
  kept,
}: {
  source: AccessTokenSource;
  locale: string;
  kept: KeptDictations | null;
  reader: string;
}): Promise<Reading> => {
  const outcome = await Result.tryPromise(async (): Promise<Reading> => {
    const pieces = await takeQuickDictation(reader);
    if (pieces === null) {
      return { type: "none" };
    }
    const session = source.session();
    // Signed out, nothing is sent: the recording waits for a retry once
    // signed in.
    if (session === undefined) {
      return { type: "failed", signedOut: true };
    }
    // Fixes the phone cannot read are not applied.
    const [choice, learned] = await Promise.all([
      readDictationChoice(deviceAccountStore, session),
      readLearnedFixes(deviceAccountStore, session).catch(() => []),
    ]);
    // Keep the original for Retry if preferences are temporarily unreadable.
    if (choice.isErr()) {
      return { type: "failed", signedOut: false };
    }
    const preferences = choice.value;
    const text = await transcribeQuickDictation({
      fetch,
      learned,
      locale,
      pieces: pieces.map((uri) => new File(uri)),
      preferences,
      source,
    });
    if (text.type === "text") {
      return text;
    }
    if (text.type === "silent") {
      await discardQuickDictation(reader);
      return text;
    }
    const isKept =
      !text.signedOut &&
      (kept?.keep({
        owner: randomUUID(),
        setup: {
          field: "document",
          matterId: null,
          modelId: chosenModelId(preferences) ?? null,
          modelClass: preferences.modelClass,
          locale,
          cleanup: preferences.cleanup,
          style: preferences.style,
          translateTo: preferences.translateTo,
        },
        pieces: text.pieces.map((piece): FinishedPiece => {
          if (piece.type === "text") {
            return piece;
          }
          const uri = pieces.at(piece.index);
          return uri === undefined
            ? panic("A dictation piece has no recording")
            : { type: "audio", uri };
        }),
        refused: text.refused,
        refusedFor: text.refusedFor,
      }) ??
        false);
    if (!isKept) {
      return { type: "failed", signedOut: text.signedOut };
    }
    // Its recordings are kept elsewhere now.
    await discardQuickDictation(reader);
    return { type: "kept", refused: text.refused, refusedFor: text.refusedFor };
  });
  return Result.isOk(outcome)
    ? outcome.value
    : { type: "failed", signedOut: false };
};

export default DictationScreen;
