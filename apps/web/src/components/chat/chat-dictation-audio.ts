import { panic, Result } from "better-result";

import { MAX_TRANSCRIPTION_AUDIO_SECONDS } from "@stll/api-contract/transcription";
import {
  DEFAULT_DICTATION_CITATION_FORM,
  writeDictationCitations,
} from "@stll/transcript/citations";
import { joinDictation } from "@stll/transcript/join";

import type { ChatEditorController } from "@/components/chat-editor-provider";
import { composerText } from "@/components/chat-editor-source";
import type { ComposerContextMenuProps } from "@/components/chat/composer-plus-menu";
import { getLiveEditor } from "@/components/live-editor";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { toAPIError } from "@/lib/errors/api";

const SAMPLE_RATE = 16_000;
const WAV_HEADER_BYTES = 44;

/** Maximum mono samples accepted by the transcription route at 16 kHz. */
const MAX_DICTATION_SAMPLES = MAX_TRANSCRIPTION_AUDIO_SECONDS * SAMPLE_RATE;

/** Recording stops itself a second short of the most audio one transcription takes. */
const DICTATION_MAX_MS = (MAX_TRANSCRIPTION_AUDIO_SECONDS - 1) * 1000;

/** A recording this small holds container headers and at most a moment of audio. */
const EMPTY_RECORDING_MAX_BYTES = 1024;

/** A headset or a call can mute the microphone for a moment; that is not told. */
const MICROPHONE_MUTED_GRACE_MS = 1000;

/** Why a recording stopped hearing the speaker. */
export type MicrophoneProblem = "muted" | "ended";

export type DictationRecording = {
  recorder: MediaRecorder;
  stream: MediaStream;
  timer: ReturnType<typeof setTimeout>;
  /** Aborted once the recording is released: nothing is told after that. */
  watch: AbortController;
};

type DictationTranscribeOutcome =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "silent" }
  | { readonly type: "too-long" }
  | { readonly type: "error"; readonly error: unknown };

type DictationStartOutcome =
  | { readonly type: "started"; readonly recording: DictationRecording }
  | { readonly type: "denied" }
  | { readonly type: "no-microphone" }
  | { readonly type: "cancelled" }
  | { readonly type: "error"; readonly error: unknown };

const MISSING_MICROPHONE_ERROR_NAMES: ReadonlySet<string> = new Set([
  "NotFoundError",
  "DevicesNotFoundError",
]);

const DENIED_MICROPHONE_ERROR_NAMES: ReadonlySet<string> = new Set([
  "NotAllowedError",
  "PermissionDeniedError",
]);

const readErrorName = (value: unknown): string | null => {
  const seen = new Set<object>();
  let current: unknown = value;
  let lastName: string | null = null;
  while (typeof current === "object" && current !== null) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    if ("name" in current && typeof current.name === "string") {
      lastName = current.name;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return lastName;
};

export const classifyMicrophoneAccessError = (
  error: unknown,
): "denied" | "no-microphone" | "error" => {
  const name = readErrorName(error);
  if (name !== null && MISSING_MICROPHONE_ERROR_NAMES.has(name)) {
    return "no-microphone";
  }
  if (name !== null && DENIED_MICROPHONE_ERROR_NAMES.has(name)) {
    return "denied";
  }
  return "error";
};

const stopTracks = (stream: MediaStream) => {
  for (const track of stream.getTracks()) {
    track.stop();
  }
};

export const releaseDictationRecording = ({
  stream,
  timer,
  watch,
}: DictationRecording) => {
  clearTimeout(timer);
  watch.abort();
  stopTracks(stream);
};

/** Mixes decoded audio channels into a mono buffer bounded to the server duration limit. */
export const mixChannelsToMono = (
  channels: readonly Float32Array[],
  maxSamples = MAX_DICTATION_SAMPLES,
): Float32Array => {
  const firstChannel = channels.at(0);
  if (firstChannel === undefined) {
    return new Float32Array(0);
  }
  const sampleCount = Math.min(firstChannel.length, maxSamples);
  const mono = new Float32Array(sampleCount);
  const channelCount = channels.length;
  for (const channel of channels) {
    const limit = Math.min(channel.length, sampleCount);
    for (let index = 0; index < limit; index++) {
      mono[index] = (mono[index] ?? 0) + (channel[index] ?? 0) / channelCount;
    }
  }
  return mono;
};

/** 16-bit PCM WAV, the one recorded format every browser can produce that
 *  the transcription route reads the duration of. */
export const encodeWav = (samples: Float32Array, sampleRate: number): Blob => {
  const view = new DataView(
    new ArrayBuffer(WAV_HEADER_BYTES + samples.length * 2),
  );
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) {
      view.setUint8(offset + index, text.codePointAt(index) ?? 0);
    }
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (const [index, sample] of samples.entries()) {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(
      WAV_HEADER_BYTES + index * 2,
      Math.round(clamped < 0 ? clamped * 0x80_00 : clamped * 0x7f_ff),
      true,
    );
  }
  return new Blob([view.buffer], { type: "audio/wav" });
};

/** The browser's recording (WebM, Ogg or MP4) as mono 16 kHz WAV. */
const recordingToWav = async (recording: Blob): Promise<File | null> => {
  // Decoding in a context at 16 kHz resamples as it decodes.
  const decoded = await new OfflineAudioContext(
    1,
    1,
    SAMPLE_RATE,
  ).decodeAudioData(await recording.arrayBuffer());
  // Background tabs can delay Stop. Never transcribe just the beginning
  // and then discard the only copy of the rest.
  if (decoded.length > MAX_DICTATION_SAMPLES) {
    return null;
  }
  const channels: Float32Array[] = [];
  for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
    channels.push(decoded.getChannelData(channel));
  }
  const mono = mixChannelsToMono(channels, MAX_DICTATION_SAMPLES);
  return new File([encodeWav(mono, SAMPLE_RATE)], "dictation.wav", {
    type: "audio/wav",
  });
};

export const applyDictatedText = (
  controller: Pick<ChatEditorController, "editor" | "focus" | "setContent">,
  text: string,
  locale = "",
  focus = true,
) => {
  const liveEditor = getLiveEditor(controller.editor);
  if (liveEditor === null) {
    return false;
  }
  if (liveEditor.isEmpty) {
    controller.setContent(composerText(text));
    if (focus) {
      controller.focus();
    }
    return true;
  }
  const before = liveEditor.getText();
  const joined = joinDictation({ before, text, names: [], locale });
  if (joined.text === "" && joined.erase === 0) {
    return !focus || liveEditor.chain().focus("end").run();
  }
  const chain = liveEditor
    .chain()
    .setTextSelection(liveEditor.state.doc.content.size - 1);
  if (focus) {
    chain.focus("end");
  }
  if (joined.erase > 0) {
    const textEnd = Math.max(1, liveEditor.state.doc.content.size - 1);
    const tail = liveEditor.state.doc.textBetween(
      Math.max(1, textEnd - joined.erase),
      textEnd,
    );
    if (tail.length === joined.erase && /^\s+$/u.test(tail)) {
      chain.deleteRange({ from: textEnd - joined.erase, to: textEnd });
    }
  }
  if (joined.text !== "") {
    chain.insertContent({ type: "text", text: joined.text });
  }
  return chain.run();
};

export const transcribeDictationAudio = async ({
  audio,
  context,
  signal,
}: {
  signal: AbortSignal;
  audio: Blob;
  context: Pick<ComposerContextMenuProps, "threadRef"> | undefined;
}): Promise<DictationTranscribeOutcome> => {
  const result = await Result.tryPromise(async () => {
    const file = await recordingToWav(audio);
    signal.throwIfAborted();
    if (file === null) {
      return null;
    }
    return await invokeCapability("dictation.transcribe", async (request) =>
      api.dictation.transcribe.post(
        {
          file,
          ...(context?.threadRef.scope === "workspace"
            ? { matterId: context.threadRef.workspaceId }
            : {}),
        },
        { ...request, fetch: { signal } },
      ),
    );
  });
  if (Result.isError(result)) {
    // A recorder stopped before its first audio packet hands over headers
    // alone, which no browser decodes.
    if (
      audio.size <= EMPTY_RECORDING_MAX_BYTES &&
      readErrorName(result.error) === "EncodingError"
    ) {
      return { type: "silent" };
    }
    return { type: "error", error: result.error };
  }
  if (result.value === null) {
    return { type: "too-long" };
  }
  if (result.value.error) {
    return { type: "error", error: toAPIError(result.value.error) };
  }
  const text = result.value.data.text.trim();
  if (text === "") {
    return { type: "silent" };
  }
  // Dictated legal citations are written in the browser's languages, as the
  // apps write them in the speaker's.
  return {
    type: "text",
    text: writeDictationCitations({
      text,
      form: DEFAULT_DICTATION_CITATION_FORM,
      tags: navigator.languages,
    }),
  };
};

/**
 * Tells of a microphone that hears nothing while `recorder` records: muted
 * past the grace period, once per mute, or gone for good. A microphone that is
 * gone ends the recording, which hands over what it holds.
 */
const watchMicrophone = ({
  onProblem,
  recorder,
  signal,
  track,
}: {
  onProblem: (problem: MicrophoneProblem) => void;
  recorder: MediaRecorder;
  signal: AbortSignal;
  track: MediaStreamTrack;
}) => {
  let grace: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(grace);
    grace = undefined;
  };
  const muted = () => {
    grace ??= setTimeout(() => {
      // Pressing Done stops the recorder before its audio arrives.
      if (recorder.state === "recording") {
        onProblem("muted");
      }
    }, MICROPHONE_MUTED_GRACE_MS);
  };
  const ended = () => {
    heard();
    onProblem("ended");
    if (recorder.state !== "inactive") {
      recorder.stop();
    }
  };
  track.addEventListener("mute", muted, { signal });
  track.addEventListener("unmute", heard, { signal });
  track.addEventListener("ended", ended, { signal });
  signal.addEventListener("abort", heard, { once: true });
  // A microphone muted before the recording fires no event.
  if (track.muted) {
    muted();
  }
};

export const acquireAndStartRecording = async ({
  isStillValid,
  onMicrophoneProblem,
  onStop,
}: {
  isStillValid: () => boolean;
  onMicrophoneProblem: (problem: MicrophoneProblem) => void;
  onStop: (audio: Blob, recorder: MediaRecorder) => void;
}): Promise<DictationStartOutcome> => {
  const streamResult = await Result.tryPromise(
    async () => await navigator.mediaDevices.getUserMedia({ audio: true }),
  );
  if (Result.isError(streamResult)) {
    if (!isStillValid()) {
      return { type: "cancelled" };
    }
    const kind = classifyMicrophoneAccessError(streamResult.error);
    switch (kind) {
      case "denied":
        return { type: "denied" };
      case "no-microphone":
        return { type: "no-microphone" };
      case "error":
        return { type: "error", error: streamResult.error };
      default:
        kind satisfies never;
        return panic("Unhandled microphone access error kind");
    }
  }

  const stream = streamResult.value;
  if (!isStillValid()) {
    stopTracks(stream);
    return { type: "cancelled" };
  }

  const startResult = Result.try(() => {
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      chunks.push(event.data);
    };
    recorder.onstop = () => {
      onStop(new Blob(chunks, { type: recorder.mimeType }), recorder);
    };
    recorder.start();
    const timer = setTimeout(() => {
      recorder.stop();
    }, DICTATION_MAX_MS);
    const watch = new AbortController();
    for (const track of stream.getAudioTracks()) {
      watchMicrophone({
        onProblem: onMicrophoneProblem,
        recorder,
        signal: watch.signal,
        track,
      });
    }
    return { recorder, stream, timer, watch };
  });

  if (Result.isError(startResult)) {
    stopTracks(stream);
    return { type: "error", error: startResult.error };
  }

  return { type: "started", recording: startResult.value };
};
