import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatest } from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";
import { resolveDotScopePalette } from "@stll/ui/speech-level";
import { cn } from "@stll/ui/utils";

import { detached } from "@/lib/detached";

import { BLOCK_MS, decibels, recentSpeech } from "./recent-speech.logic";

type Reading = ReturnType<ReturnType<typeof recentSpeech>>;

const paint = (canvas: HTMLCanvasElement, reading: Reading, still: boolean) => {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const cols = Math.floor(width / 5);
  if (cols < 2 || !height) {
    return;
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const { core } = resolveDotScopePalette(
    document.documentElement.classList.contains("dark"),
    0,
  );
  ctx.fillStyle = `rgb(${core.join(",")})`;
  const pitch = 4.9;
  const radius = Math.max(
    0,
    Math.min(4, Math.floor((height - 3.8) / (2 * pitch))),
  );
  const rtl = getComputedStyle(canvas).direction === "rtl";
  for (let x = 0; x < cols; x++) {
    const level = reading.at(x / (cols - 1), still);
    const cx = ((rtl ? cols - x - 0.5 : x + 0.5) * width) / cols;
    for (let y = -radius; y <= radius; y++) {
      if (reading.quiet && y !== 0) {
        continue;
      }
      const power =
        level === 0
          ? 0
          : Math.min(
              1,
              Math.max(0, level * (radius + 0.6) - Math.abs(y) + 0.55),
            );
      const side = still ? 3.6 : 2.1 + power * 1.7;
      ctx.globalAlpha = reading.quiet
        ? 0.32
        : 0.085 + 0.915 * power * (reading.dim ? 0.28 : 1);
      ctx.fillRect(
        cx - side / 2,
        height / 2 + y * pitch - side / 2,
        side,
        side,
      );
    }
  }
};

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
        paint(canvas.current, frame, still.current);
      }
    }, BLOCK_MS);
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
