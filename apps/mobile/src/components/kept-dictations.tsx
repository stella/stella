import { createContext, use, useState } from "react";

import { panic } from "better-result";
import { randomUUID } from "expo-crypto";
import { AppState } from "react-native";

import { applyLearnedFixes } from "@stll/transcript/corrections";
import { respell } from "@stll/transcript/spelling";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";

import { transcribePiece } from "@/components/dictation-transcription";
import { epochMilliseconds } from "@/connection/clock";
import { withinOrganization } from "@/connection/organization-source";
import type { AccessTokenSource, StoredSession } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import { watchNetwork } from "@/native/dictation-device";
import { clearLeftoverRecordings } from "@/native/dictation-recordings";
import {
  forgetKeptDictation,
  keepDictation,
  keptRecordingUri,
  listKeptDictations,
  removeKeptRecording,
  removeKeptRecordings,
  updateKeptDictation,
} from "@/native/kept-dictation-files";
import { finalText, readMatterVocabulary } from "@/state/dictation";
import { joinChunks } from "@/state/dictation-chunks";
import {
  recordingsToTranscribe,
  retriesByItself,
  transcribedTexts,
  withTranscribed,
} from "@/state/dictation-kept";
import { readLearnedFixes } from "@/state/dictation-learned";
import { readDictationChoice } from "@/state/dictation-preferences";
import type { DictationPreferences } from "@/state/dictation-preferences";
import { createKeptDictations } from "@/state/kept-dictations";
import type {
  KeptDictations,
  RetryOutcome,
  WaitingDictation,
} from "@/state/kept-dictations";

const KeptDictationsContext = createContext<KeptDictations | null>(null);

/**
 * The signed-in account's kept dictations (`state/kept-dictations`), for
 * every dictation field under it: read from the phone as the account opens,
 * retried as the phone comes online or back to the front, and dropped with
 * the account. Signed out, fields keep nothing.
 */
export const KeptDictationsProvider = ({
  children,
}: React.PropsWithChildren) => {
  const { state } = useSession();
  useMountEffect(() => {
    clearLeftoverRecordings();
  });
  const session =
    state.status === "signed-in" ? state.source.session() : undefined;
  if (state.status !== "signed-in" || session === undefined) {
    return (
      <KeptDictationsContext value={null}>{children}</KeptDictationsContext>
    );
  }
  return (
    // Each sign-in has its own token source, so its own store.
    <AccountKeptDictations
      key={`${session.serverUrl} ${session.userId} ${session.signInId}`}
      session={session}
      source={state.source}
    >
      {children}
    </AccountKeptDictations>
  );
};

/** The kept dictations of the account signed in now; null signed out. */
export const useKeptDictations = (): KeptDictations | null =>
  use(KeptDictationsContext);

const AccountKeptDictations = ({
  children,
  session,
  source,
}: React.PropsWithChildren<{
  session: StoredSession;
  source: AccessTokenSource;
}>) => {
  const [store] = useState(() =>
    createKeptDictations({
      account: () => ({
        serverUrl: session.serverUrl,
        userId: session.userId,
        signInId: session.signInId,
        organizationId: source.session()?.organizationId ?? null,
      }),
      files: {
        list: listKeptDictations,
        keep: keepDictation,
        update: updateKeptDictation,
        removeRecording: removeKeptRecording,
        removeRecordings: removeKeptRecordings,
        forget: forgetKeptDictation,
      },
      // Checked at each request it makes: the names, the audio, the clean-up.
      retry: async (kept) =>
        await retryKept(withinOrganization(source, kept.organizationId), kept),
      now: epochMilliseconds,
      later: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => {
          clearTimeout(timer);
        };
      },
      newId: randomUUID,
    }),
  );

  useExternalSyncEffect(() => {
    // What an earlier run kept that cannot be listed stays on the phone for
    // the next launch to find.
    void (async () => {
      await store.load();
      await store.retryWaiting();
    })();
    const foreground = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        void store.retryWaiting();
      }
    });
    const network = watchNetwork((online) => {
      if (online) {
        void store.retryWaiting();
      }
    });
    return () => {
      foreground.remove();
      network?.remove();
      store.stop();
    };
  }, [store]);

  return (
    <KeptDictationsContext value={store}>{children}</KeptDictationsContext>
  );
};

/**
 * Transcribes a kept dictation's recordings that have no text yet, with
 * the model, matter and cleanup it was recorded with; the matter's names
 * are read again, as they may have grown since. One refused for its model
 * goes with the model picked now (`modelFor`).
 */
const retryKept = async (
  source: AccessTokenSource,
  kept: WaitingDictation,
): Promise<RetryOutcome> => {
  const vocabulary =
    kept.matterId === null
      ? []
      : (
          await readMatterVocabulary({ fetch, source, matterId: kept.matterId })
        ).unwrapOr([]);
  const model = await modelFor(source, kept);
  const choice = {
    modelId: model.modelId ?? undefined,
    modelClass: model.modelClass,
    matterId: kept.matterId ?? undefined,
    vocabulary,
  };
  const outcomes = await Promise.all(
    recordingsToTranscribe(kept.state.pieces).map(async (file) => ({
      file,
      result: await transcribePiece({
        source,
        uri: keptRecordingUri(kept.id, file),
        choice,
      }),
    })),
  );
  const texts = new Map(
    outcomes.flatMap(({ file, result }) =>
      result.isOk() ? [[file, result.value] as const] : [],
    ),
  );
  const pieces = withTranscribed(kept.state.pieces, texts);
  const all = transcribedTexts(pieces);
  if (all === null) {
    const failures = outcomes.flatMap(({ result }) =>
      result.isErr() ? [result.error] : [],
    );
    // One refused recording makes the dictation wait for the person, as
    // retrying by itself would send it again and again.
    const error =
      failures.find((failure) => !retriesByItself(failure)) ?? failures.at(0);
    if (error === undefined) {
      return panic("A recording was left without text and without a failure");
    }
    return { type: "failed", pieces, error, model };
  }
  const joined = joinChunks(all);
  if (joined === "") {
    return { type: "silent" };
  }
  const session = source.session();
  // How citations are written is the person's choice now, as their learned
  // fixes are; a choice the phone cannot read leaves them as dictated.
  const citations =
    session === undefined
      ? "as-dictated"
      : (await readDictationChoice(deviceAccountStore, session)).match({
          ok: (preferences) => preferences.citations,
          err: () => "as-dictated" as const,
        });
  const text = await finalText({
    fetch,
    source,
    appKind: kept.field === "document" ? "document" : "chat",
    cleanup: kept.cleanup,
    style: kept.style,
    translateTo: kept.translateTo,
    citations,
    spoken: [kept.locale],
    joined,
    locale: kept.locale,
  });
  // Fixes the phone cannot read are not applied; the text stays as heard.
  const learned =
    session === undefined
      ? []
      : await readLearnedFixes(deviceAccountStore, session).catch(() => []);
  return {
    type: "transcribed",
    dictated: {
      raw: joined,
      text: respell(applyLearnedFixes(text, learned), vocabulary),
      names: vocabulary,
    },
  };
};

/**
 * The model a retry names: the one the dictation was recorded with, or,
 * for one whose model is not offered or did not answer, the one the
 * person has picked since, as the refusal told them to.
 */
const modelFor = async (
  source: AccessTokenSource,
  kept: WaitingDictation,
): Promise<Pick<DictationPreferences, "modelId" | "modelClass">> => {
  const session = source.session();
  if (kept.state.refusedFor === null || session === undefined) {
    return { modelId: kept.modelId, modelClass: kept.modelClass };
  }
  // Choices the phone cannot read keep the dictation's own model, which the
  // server refuses again: never the default in their place.
  const { modelId, modelClass } = (
    await readDictationChoice(deviceAccountStore, session)
  ).unwrapOr({ modelId: kept.modelId, modelClass: kept.modelClass });
  return { modelId, modelClass };
};
