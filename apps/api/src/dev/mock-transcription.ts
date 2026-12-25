import { panic, Result } from "better-result";
import * as v from "valibot";

import { MANAGED_TRANSCRIPTION_URLS } from "@/api/lib/chat/provider-data-policy";

// The test stack's side of a transcription. No speech model runs there, so a
// recording is told by the tones it holds: the answer names each tone in the
// order it sounds, and a piece that is lost, doubled or out of place shows.

const WINDOW_MS = 100;
/** Quieter than this, on a 16-bit scale, is a pause. */
const QUIET_PEAK = 600;
/** Shorter than this, a sound is the edge of a tone and a pause is a gap. */
const HEARD_MIN_WINDOWS = 5;
/** Coarse, so compressed audio still gives the tone that was played. */
const HERTZ_STEP = 100;

const requestSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    input_audio: v.object({ data: v.string(), format: v.literal("wav") }),
  }),
);

/** The samples of a mono 16-bit WAV, the one form both callers send. */
const readWav = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 44));
  if (
    header.slice(0, 4) !== "RIFF" ||
    header.slice(36, 40) !== "data" ||
    view.getUint16(22, true) !== 1 ||
    view.getUint16(34, true) !== 16
  ) {
    return panic("The test transcription reads mono 16-bit WAV only");
  }
  const samples = Array.from(
    { length: Math.floor((bytes.byteLength - 44) / 2) },
    (_, index) => view.getInt16(44 + index * 2, true),
  );
  return { rate: view.getUint32(24, true), samples };
};

/** The tone of one window, or null for a pause. */
const toneOf = (window: readonly number[], rate: number): number | null => {
  if (window.every((sample) => Math.abs(sample) < QUIET_PEAK)) {
    return null;
  }
  const rises = window.filter(
    (sample, index) => sample >= 0 && (window[index - 1] ?? 0) < 0,
  ).length;
  const hertz = (rises * rate) / window.length;
  return Math.round(hertz / HERTZ_STEP) * HERTZ_STEP;
};

/** What the test transcription hears in a recording. */
export const transcribeTones = (wav: Uint8Array) => {
  const { rate, samples } = readWav(wav);
  const size = Math.round((rate * WINDOW_MS) / 1000);
  const heard: { tone: number | null; windows: number }[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    const tone = toneOf(samples.slice(start, start + size), rate);
    const last = heard.at(-1);
    if (last?.tone === tone) {
      last.windows += 1;
    } else {
      heard.push({ tone, windows: 1 });
    }
  }
  const lasting = heard.filter(({ windows }) => windows >= HEARD_MIN_WINDOWS);
  const tones = lasting.flatMap(({ tone }, index) =>
    tone !== null && tone !== lasting[index - 1]?.tone ? [tone] : [],
  );
  return {
    text: tones.map((tone) => `A tone of ${tone} hertz.`).join(" "),
    duration: samples.length / rate,
  };
};

type Fetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

/** Answers transcription requests; every other request goes out as before. */
export const answerTranscriptions =
  (send: Fetch): Fetch =>
  async (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    if (
      !Object.values(MANAGED_TRANSCRIPTION_URLS).some((url) => url === target)
    ) {
      return await send(input, init);
    }
    const request = v.safeParse(requestSchema, init?.body);
    if (!request.success) {
      return panic("The transcription request has another form than expected");
    }
    const answer = Result.try(() =>
      transcribeTones(Uint8Array.fromBase64(request.output.input_audio.data)),
    );
    return Result.isError(answer)
      ? panic("The test transcription cannot read this recording")
      : Response.json(answer.value);
  };
