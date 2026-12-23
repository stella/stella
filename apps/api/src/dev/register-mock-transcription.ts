import { Result } from "better-result";
import * as v from "valibot";

import { TRANSCRIPTION_MODELS } from "@stll/ai-catalog/transcription";

import { readAdmissibleAudioDuration } from "@/api/handlers/dictation/audio-duration";
import { transcribeAudio } from "@/api/handlers/dictation/provider";
import { DEFAULT_DICTATION_DEPENDENCIES } from "@/api/handlers/dictation/transcribe";
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Dev/test-only preload, never imported from `src/server.ts`. It answers for
// the managed provider when a saved recording is transcribed, so everything up
// to the wire runs: choosing the model, building the request, and reading the
// answer. The audio decides the duration; the text is always the same.
// Audio of about four seconds is refused the first time it arrives, so a
// journey can see one failed attempt; record new audio for each attempt at it.
requireLocalDevOpen("Mock transcription");

const MOCK_TRANSCRIPT = "The parties agreed to sign the lease on Monday.";

const REFUSED_ONCE_SECONDS = 4;
const refused = new Set<string>();

const requestSchema = v.object({
  model: v.picklist(Object.keys(TRANSCRIPTION_MODELS)),
  input_audio: v.object({
    data: v.pipe(v.string(), v.base64()),
    format: v.picklist(["wav", "m4a"]),
  }),
});

const answerTranscription = async (
  input: string | URL,
  init: RequestInit,
): Promise<Response> => {
  const parsed = v.safeParse(
    requestSchema,
    await new Request(input, init).json(),
  );
  if (!parsed.success) {
    return Response.json({ error: "Invalid request" }, { status: 400 });
  }
  const { data, format } = parsed.output.input_audio;
  const measured = readAdmissibleAudioDuration(
    Uint8Array.fromBase64(data),
    format,
  );
  if (measured.isErr()) {
    return Response.json({ error: "Unreadable audio" }, { status: 400 });
  }
  const duration = measured.value / 1000;
  const audio = Bun.hash(data).toString();
  if (Math.round(duration) === REFUSED_ONCE_SECONDS && !refused.has(audio)) {
    refused.add(audio);
    return Response.json({ error: "Unavailable" }, { status: 503 });
  }
  return Response.json({
    text: MOCK_TRANSCRIPT,
    language: "en",
    duration,
    segments: [{ start: 0, end: duration, text: MOCK_TRANSCRIPT }],
  });
};

DEFAULT_DICTATION_DEPENDENCIES.deployment = () => ({
  openRouter: true,
  elevenLabs: null,
});
DEFAULT_DICTATION_DEPENDENCIES.credential = async () =>
  await Promise.resolve(
    Result.ok({ type: "static" as const, apiKey: "answered-locally" }),
  );
DEFAULT_DICTATION_DEPENDENCIES.transcribe = async (options) =>
  await transcribeAudio({ ...options, fetch: answerTranscription });
