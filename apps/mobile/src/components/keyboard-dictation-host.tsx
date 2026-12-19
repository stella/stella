import { Result } from "better-result";
import { File } from "expo-file-system";
import { Alert, AppState, Platform } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import type { LearnedFix } from "@stll/transcript/corrections";
import {
  useExternalSyncEffect,
  useLatest,
  useLatestCallback,
} from "@stll/ui/effects";

import { useChanged } from "@/components/changes";
import { discardRecording } from "@/components/dictation-transcription";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import {
  deliverKeyboardOutcome,
  endKeyboardSession,
  finishKeyboardTimer,
  keyboardDictationAvailable,
  onKeyboardDictation,
  setKeyboardCloudModels,
  setKeyboardMicrophone,
  setKeyboardPins,
  takeKeyboardPieces,
  takeKeyboardTimer,
} from "@/native/keyboard-dictation";
import {
  finishDictation,
  readDictationModels,
  transcribeWithinClass,
} from "@/state/dictation";
import { classOf } from "@/state/dictation-fallback";
import type { ModelClass } from "@/state/dictation-fallback";
import { readLearnedFixes } from "@/state/dictation-learned";
import {
  chosenModelId,
  readDictationChoice,
} from "@/state/dictation-preferences";
import type { DictationPreferences } from "@/state/dictation-preferences";
import {
  keyboardJobs,
  transcriptionLanguage,
} from "@/state/keyboard-dictation";
import type { KeyboardLanguage } from "@/state/keyboard-dictation";
import { startTimer } from "@/state/timers";

// Darwin wakeups, launch and foreground all consume the same one-shot
// request. A URL alone carries no authority to start a timer.
const useKeyboardTimer = (source: AccessTokenSource | null) => {
  const changed = useChanged();
  const { end } = useSession();
  const t = useTranslations("keyboard");
  const drain = useLatestCallback(() => {
    const id = takeKeyboardTimer();
    if (id === null) {
      return;
    }
    const fail = () => {
      finishKeyboardTimer(id, false);
      if (AppState.currentState === "active") {
        Alert.alert(t("timerFailed"));
      }
    };
    if (source === null) {
      fail();
      return;
    }
    if (source.session() === undefined) {
      fail();
      return;
    }
    const start = async () => {
      const result = await startTimer({
        description: null,
        matterId: null,
        fetch,
        source,
      });
      if (result.isErr()) {
        fail();
        if (result.error._tag === "SignedOutError") {
          end(source);
        }
        return;
      }
      finishKeyboardTimer(id, true);
      changed("timers");
    };
    void start().catch(fail);
  });

  useExternalSyncEffect(() => {
    if (Platform.OS !== "ios" || !keyboardDictationAvailable()) {
      return undefined;
    }
    const stop = onKeyboardDictation("onTimer", drain);
    const foreground = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        drain();
      }
    });
    drain();
    return () => {
      foreground.remove();
      stop();
    };
  }, [drain]);
};

/**
 * Transcribes what the stella keyboard records. The native session records
 * in pieces and hands each over as it ends; each is transcribed through
 * stella, as the composer's dictation is, with the person's model, cleanup
 * and learned fixes, and the dictation's text goes back to the keyboard. Signed out,
 * the session closes and what it recorded is deleted unheard.
 */
export const KeyboardDictationHost = () => {
  const { state } = useSession();
  const locale = useLocale();
  // The latest language for cleanup, without starting the jobs over: a
  // dictation under way keeps its pieces.
  const cleanupLocale = useLatest(locale);
  const source = state.status === "signed-in" ? state.source : null;

  useKeyboardTimer(source);
  useExternalSyncEffect(() => {
    if (!keyboardDictationAvailable()) {
      return undefined;
    }
    if (source === null) {
      setKeyboardPins(null);
      endKeyboardSession();
      // The audio stays on the phone only until it is transcribed.
      for (const { uri } of takeKeyboardPieces()) {
        if (uri !== undefined) {
          discardRecording(uri);
        }
      }
      return undefined;
    }
    const jobs = keyboardJobs({
      prepare: async () => await readSetup(source),
      transcribe: async (piece, setup) => await pieceText(source, piece, setup),
      finish: async (joined, setup, languages) =>
        setup === null
          ? joined
          : await keyboardText({
              source,
              joined,
              setup,
              languages,
              locale: cleanupLocale.current,
            }),
      deliver: (jobId, outcome) => {
        deliverKeyboardOutcome(jobId, outcome);
      },
    });
    const drain = () => {
      // `take` delivers every outcome itself and never rejects.
      void jobs.take(takeKeyboardPieces());
    };
    const session = source.session();
    void (async () => {
      const [choice, models] = await Promise.all([
        readDictationChoice(deviceAccountStore, session),
        readDictationModels({ fetch, source }),
      ]);
      if (choice.isOk()) {
        setKeyboardMicrophone(choice.value.microphone);
      }
      if (models.isOk()) {
        setKeyboardCloudModels(
          models.value.models.map(({ displayName, id }) => ({
            id,
            label: displayName,
          })),
          choice.isOk() ? choice.value.modelId : null,
        );
      }
    })();
    const stop = onKeyboardDictation("onCapture", drain);
    drain();
    return stop;
  }, [source, cleanupLocale]);

  return null;
};

/** How this person's keyboard dictations are transcribed and tidied, read once per dictation. */
type KeyboardSetup = {
  readonly preferences: DictationPreferences;
  /** The fixes learned from the person's corrections on this phone. */
  readonly learned: readonly LearnedFix[];
  /** Offered cloud model classes by id, for a model picked directly on the keyboard. */
  readonly modelClasses: ReadonlyMap<string, ModelClass | null>;
};

/**
 * The person's dictation choices on this phone; null when they cannot be
 * read. The default in their place could send the audio to a model of
 * another provider, region or retention than the one picked, so such a
 * dictation goes nowhere and fails. Learned fixes only tidy the text, so
 * fixes it cannot read are none.
 */
const readSetup = async (
  source: AccessTokenSource,
): Promise<KeyboardSetup | null> => {
  const session = source.session();
  const [preferences, learned, models] = await Promise.all([
    readDictationChoice(deviceAccountStore, session),
    session === undefined
      ? []
      : readLearnedFixes(deviceAccountStore, session).catch(() => []),
    readDictationModels({ fetch, source }),
  ]);
  if (preferences.isOk()) {
    setKeyboardMicrophone(preferences.value.microphone);
    const modelClasses = new Map<string, ModelClass | null>();
    if (models.isOk()) {
      for (const model of models.value.models) {
        modelClasses.set(model.id, classOf(model));
      }
      setKeyboardCloudModels(
        models.value.models.map(({ displayName, id }) => ({
          id,
          label: displayName,
        })),
        preferences.value.modelId,
      );
    }
    return { preferences: preferences.value, learned, modelClasses };
  }
  return null;
};

/**
 * One piece's text, null when it could not be transcribed: with the model
 * the person picked (on the keyboard or in Settings), or only one of its
 * provider, region side and retention when the server cannot serve it
 * (`transcribeWithinClass`), in the keyboard's language. The recording is
 * deleted once its upload has settled.
 */
const pieceText = async (
  source: AccessTokenSource,
  {
    language,
    modelId: pieceModelId,
    uri,
  }: {
    readonly language: KeyboardLanguage;
    readonly modelId?: string | undefined;
    readonly uri: string;
  },
  setup: KeyboardSetup | null,
): Promise<string | null> => {
  if (setup === null) {
    discardRecording(uri);
    return null;
  }
  const { modelClasses, preferences } = setup;
  const keyboardModelId =
    pieceModelId !== undefined && modelClasses.has(pieceModelId)
      ? pieceModelId
      : undefined;
  const resolvedModelId = keyboardModelId ?? chosenModelId(preferences);
  const resolvedModelClass =
    keyboardModelId !== undefined
      ? (modelClasses.get(keyboardModelId) ?? null)
      : preferences.modelClass;
  const transcribed = await Result.tryPromise(async () => {
    const audio = new File(uri);
    return await transcribeWithinClass({
      fetch,
      source,
      audio,
      choice: {
        modelId: resolvedModelId,
        modelClass: resolvedModelClass,
        language: transcriptionLanguage(language),
      },
    });
  });
  discardRecording(uri);
  return transcribed.isOk() && transcribed.value.isOk()
    ? transcribed.value.value
    : null;
};

/**
 * The joined text with its citations written, tidied by stella AI in the
 * person's style and language when they turned that on (the words as heard
 * when cleanup fails), with the fixes learned from their corrections.
 * Citations follow the languages picked on the keyboard, or the app's when
 * the keyboard left it to the transcription.
 */
const keyboardText = async ({
  joined,
  languages,
  locale,
  setup: { learned, preferences },
  source,
}: {
  joined: string;
  languages: readonly KeyboardLanguage[];
  locale: string;
  setup: KeyboardSetup;
  source: AccessTokenSource;
}): Promise<string> => {
  const picked = languages.flatMap((language) => {
    const tag = transcriptionLanguage(language);
    return tag === undefined ? [] : [tag];
  });
  const { text } = await finishDictation({
    fetch,
    source,
    preferences,
    learned,
    joined,
    locale,
    spoken: picked.length > 0 ? picked : [locale],
    appKind: "other",
  });
  return text;
};
