import { type ReactNode, type RefObject, use, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  useExternalSyncEffect,
  useLatest,
  useLayoutSyncEffect,
  useMountEffect,
  useMountLayoutEffect,
} from "@stll/ui/effects";

import { registerUnsavedWork } from "@/hooks/unsaved-work-registry";
import { useMessageLocale } from "@/i18n/message-locale";
import { detached } from "@/lib/detached";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

import type { DictationProps } from "./chat-composer-dictation";
import {
  acquireAndStartRecording,
  applyDictatedText,
  type DictationRecording,
  releaseDictationRecording,
  transcribeDictationAudio,
} from "./chat-dictation-audio";
import { dictationUnavailable, warmDictation } from "./dictation-availability";
import { DictationControls } from "./dictation-controls";
import { ChatDictationHandoff, type KeptTake } from "./dictation-handoff";

export type Take =
  | { phase: "unavailable" }
  | { phase: "starting" }
  | { phase: "listening"; stream: MediaStream; started: number }
  | { phase: "writing"; recovery: KeptTake }
  | KeptTake;

export const DictationSession = (
  props: DictationProps & {
    done: () => void;
    children: ReactNode;
    ownsFocus: RefObject<boolean>;
    setFocus: (inside: boolean) => void;
    idle: (press: () => void) => ReactNode;
  },
) => {
  const t = useTranslations();
  const client = useQueryClient();
  const { ownsFocus } = props;
  const locale = useMessageLocale();
  const current = useLatest(props);
  const handoff = use(ChatDictationHandoff);
  const thread = props.context?.threadRef;
  const [take, setTake] = useState<Take>(
    () => handoff?.read(thread)?.take ?? { phase: "starting" },
  );
  const threadId = thread?.scope === "global" ? thread.threadId : undefined;
  useLayoutSyncEffect(() => {
    if (!threadId || (take.phase !== "failed" && take.phase !== "writing")) {
      return undefined;
    }
    // The old request stops on unmount. Carry its recording, never resubmit it.
    return handoff?.offer({
      threadId,
      session: DictationSession,
      take: take.phase === "failed" ? take : take.recovery,
    });
  }, [handoff, threadId, take]);
  const isRecordingOpen =
    take.phase === "listening" ||
    take.phase === "writing" ||
    take.phase === "failed";
  // The recording lives only in this page.
  useExternalSyncEffect(
    () => (isRecordingOpen ? registerUnsavedWork() : undefined),
    [isRecordingOpen],
  );
  const active = useRef<DictationRecording | null>(null);
  const owner = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const visible = useRef(false);
  const interrupted = useRef(false);
  const transcribe = async (recovery: KeptTake, signal: AbortSignal) => {
    const { audio } = recovery;
    const outcome = await transcribeDictationAudio({
      audio,
      context: current.current.context,
      signal,
    });
    if (signal.aborted) {
      return;
    }
    writing.current = false;
    const { controller, done } = current.current;
    if (
      visible.current &&
      outcome.type === "text" &&
      applyDictatedText(controller, outcome.text, locale, ownsFocus.current)
    ) {
      if (threadId) {
        handoff?.clear(threadId, audio);
      }
      done();
      return;
    }
    setTake({
      ...recovery,
      reason: outcome.type === "text" ? "error" : outcome.type,
    });
  };
  const submit = (recovery: KeptTake) => {
    const signal = owner.current?.signal;
    if (!signal || signal.aborted || writing.current) {
      return;
    }
    writing.current = true;
    setTake({ phase: "writing", recovery });
    detached(
      transcribe(recovery, signal),
      "chat-composer-dictation.transcribe",
    );
  };
  const release = () => {
    const recording = active.current;
    active.current = null;
    if (recording) {
      if (recording.recorder.state === "recording") {
        recording.recorder.stop();
      }
      releaseDictationRecording(recording);
    }
  };
  const start = async (signal: AbortSignal) => {
    const retired = () => signal.aborted;
    const isCurrent = () => !retired() && visible.current;
    // A strict-mode mount that has already retired must not ask for the mic.
    await Promise.resolve();
    if (retired()) {
      return;
    }
    if (!visible.current || current.current.disabled) {
      current.current.done();
      return;
    }
    if (dictationUnavailable(client)) {
      setTake({ phase: "unavailable" });
      detached(warmDictation(client), "chat-composer-dictation.refresh");
      return;
    }
    const outcome = await acquireAndStartRecording({
      isStillValid: isCurrent,
      onMicrophoneProblem: (problem) => {
        if (!signal.aborted) {
          notifyUserProblem(
            "expected",
            problem === "ended"
              ? t("chat.dictationMicrophoneEnded")
              : t("chat.dictationMicrophoneMuted"),
          );
        }
      },
      onStop: (audio, recorder) => {
        if (signal.aborted || active.current?.recorder !== recorder) {
          return;
        }
        release();
        const recovery: KeptTake = {
          phase: "failed",
          audio,
          reason: "error",
          saved: false,
        };
        if (interrupted.current || !visible.current) {
          setTake(recovery);
          return;
        }
        submit(recovery);
      },
    });
    if (outcome.type === "started") {
      if (!isCurrent()) {
        releaseDictationRecording(outcome.recording);
        if (!signal.aborted) {
          current.current.done();
        }
        return;
      }
      active.current = outcome.recording;
      setTake({
        phase: "listening",
        stream: outcome.recording.stream,
        started: performance.now(),
      });
      return;
    }
    if (signal.aborted) {
      return;
    }
    if (outcome.type === "error") {
      notifyUserError(outcome.error, t("chat.dictationFailed"));
    } else if (outcome.type !== "cancelled") {
      notifyUserProblem(
        "expected",
        outcome.type === "denied"
          ? t("chat.dictationDenied")
          : t("chat.dictationNoMicrophone"),
      );
    }
    current.current.done();
  };
  // Suspense reconnects layout effects. Stop a hidden mic, but only a new
  // session mounted by a press may request access or replace a kept take.
  useMountLayoutEffect(() => {
    visible.current = true;
    return () => {
      visible.current = false;
      const recording = active.current;
      if (recording?.recorder.state === "recording") {
        interrupted.current = true;
        recording.recorder.stop();
        releaseDictationRecording(recording);
      }
    };
  });
  useMountEffect(() => {
    const session = new AbortController();
    owner.current = session;
    if (take.phase === "failed" && threadId) {
      handoff?.clear(threadId, take.audio);
    } else {
      detached(start(session.signal), "chat-composer-dictation.acquire");
    }
    return () => {
      session.abort();
      release();
    };
  });
  const stop = () => {
    const recorder = active.current?.recorder;
    if (recorder?.state === "recording") {
      recorder.stop();
    }
  };
  const forget = () => {
    if (threadId && take.phase === "failed") {
      handoff?.clear(threadId, take.audio);
    }
  };
  const discard = () => {
    forget();
    owner.current?.abort();
    release();
    props.done();
    if (ownsFocus.current) {
      props.controller.focus();
    }
  };
  const restart = () => {
    const signal = owner.current?.signal;
    if (
      !signal ||
      signal.aborted ||
      writing.current ||
      current.current.disabled
    ) {
      return;
    }
    forget();
    interrupted.current = false;
    setTake({ phase: "starting" });
    detached(start(signal), "chat-composer-dictation.acquire");
  };
  return (
    <DictationControls
      ownsFocus={ownsFocus}
      setFocus={props.setFocus}
      idle={props.idle}
      restart={restart}
      take={take}
      markSaved={() => {
        if (take.phase === "failed") {
          setTake({ ...take, saved: true });
        }
      }}
      finish={stop}
      discard={discard}
      retry={submit}
      disabled={props.disabled}
    >
      {props.children}
    </DictationControls>
  );
};
