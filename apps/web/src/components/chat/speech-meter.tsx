import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatest } from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";
import {
  paintSpeech,
  recentSpeech,
  SPEECH_FRAME_MS,
} from "@stll/ui/speech-level";
import { cn } from "@stll/ui/utils";

import { detached } from "@/lib/detached";

import { decibels } from "./recent-speech.logic";

const closeAudio = (context: AudioContext) => {
  detached(context.close(), "dictation.close-meter");
};

const listen = (stream: MediaStream) =>
  Result.try(() => new AudioContext()).andThen((context) => {
    const connected = Result.try(() => {
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      if (context.state === "suspended") {
        detached(context.resume(), "dictation.resume-meter");
      }
      return {
        read() {
          if (context.state !== "running") {
            return null;
          }
          analyser.getFloatTimeDomainData(samples);
          return decibels(samples);
        },
        close() {
          source.disconnect();
          closeAudio(context);
        },
      };
    });
    if (Result.isError(connected)) {
      closeAudio(context);
    }
    return connected;
  });

export const SpeechMeter = ({
  stream,
  started,
}: {
  stream: MediaStream;
  started: number;
}) => {
  const t = useTranslations();
  const [status, setStatus] = useState<"voice" | "quiet" | "unavailable">(
    "voice",
  );
  const canvas = useRef<HTMLCanvasElement>(null);
  const still = useLatest(usePrefersReducedMotion());
  useExternalSyncEffect(() => {
    const meter = listen(stream);
    if (Result.isError(meter)) {
      const idle = setTimeout(() => setStatus("unavailable"), 0);
      return () => clearTimeout(idle);
    }
    const sample = recentSpeech();
    const timer = setInterval(() => {
      const db = meter.value.read();
      if (db === null) {
        setStatus("unavailable");
        return;
      }
      const frame = sample(performance.now() - started, db);
      setStatus(frame.quiet ? "quiet" : "voice");
      if (canvas.current) {
        paintSpeech(canvas.current, frame, still.current);
      }
    }, SPEECH_FRAME_MS);
    return () => {
      clearInterval(timer);
      meter.value.close();
    };
  }, [stream, started, still]);
  return (
    <div className="flex min-h-11 min-w-0 flex-1 flex-col justify-center">
      <span
        role="status"
        className="text-center text-sm font-medium empty:sr-only"
      >
        {status === "quiet" && (
          <>
            <span data-long-silence="">{t("chat.dictationQuiet")}</span>
            <span data-short-silence="" aria-hidden="true">
              {t("chat.dictationQuietShort")}
            </span>
          </>
        )}
        {status === "unavailable" && t("chat.dictationMeterUnavailable")}
      </span>
      <canvas
        ref={canvas}
        aria-hidden="true"
        className={cn("w-full", status === "voice" ? "h-11" : "h-3")}
      />
    </div>
  );
};
