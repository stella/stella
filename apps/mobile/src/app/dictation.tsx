import { Suspense, use, useState } from "react";

import { panic, Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { File } from "expo-file-system";
import { usePreventRemove } from "expo-router";
import { Alert } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { useExternalSyncEffect } from "@stll/ui/effects";

import {
  DictationStage,
  FailedStage,
  TranscribingStage,
} from "@/components/dictation-stage";
import { DictationText } from "@/components/dictation-text";
import { useKeptDictations } from "@/components/kept-dictations";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import {
  discardQuickDictation,
  takeQuickDictation,
} from "@/native/quick-dictation";
import type { Dictated } from "@/state/dictation";
import { readLearnedFixes } from "@/state/dictation-learned";
import {
  chosenModelId,
  readDictationChoice,
} from "@/state/dictation-preferences";
import type { FinishedPiece, KeptDictations } from "@/state/kept-dictations";
import { transcribeQuickDictation } from "@/state/quick-dictation";
import type { QuickDictationText } from "@/state/quick-dictation";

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

/** What is kept from a recording made outside the app waits where this screen shows it. */
const SCREEN_FIELD = "document";

/**
 * What the sheet found: a dictation's text, or none waiting; or, as a piece
 * could not be transcribed, the dictation kept with the composer's, or,
 * when the phone could not keep it, failed for a retry here.
 */
type Reading =
  | Exclude<QuickDictationText, { type: "failed" }>
  | { readonly type: "none" }
  | { readonly type: "kept" }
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
    <Suspense fallback={<TranscribingStage />}>
      <LoadedDictation
        reader={reader}
        onRetry={onRetry}
        reading={reading}
        source={source}
      />
    </Suspense>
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

  switch (review.type) {
    case "text":
      return <DictationText initial={review} source={source} />;
    // A kept one waits with the screen's others, which the stage shows.
    case "kept":
    case "none":
    case "silent":
      return (
        <DictationStage
          onText={setRecorded}
          silent={review.type === "silent"}
        />
      );
    case "failed":
      return <FailedStage onRetry={onRetry} />;
    default:
      review satisfies never;
      return panic("Unknown dictation reading");
  }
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
          field: SCREEN_FIELD,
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
    return { type: "kept" };
  });
  return Result.isOk(outcome)
    ? outcome.value
    : { type: "failed", signedOut: false };
};

export default DictationScreen;
