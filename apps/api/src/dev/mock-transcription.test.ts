import { describe, expect, test } from "bun:test";

import { MANAGED_TRANSCRIPTION_URLS } from "@/api/lib/chat/provider-data-policy";

import { answerTranscriptions, transcribeTones } from "./mock-transcription";

const RATE = 16_000;

type Sound = { hertz: number; seconds: number };

/** A mono 16-bit WAV of these sounds; 0 hertz is a pause. */
const wavOf = (sounds: readonly Sound[]) => {
  const samples = sounds.flatMap(({ hertz, seconds }) =>
    Array.from({ length: seconds * RATE }, (_, index) =>
      Math.round(Math.sin((index * hertz * 2 * Math.PI) / RATE) * 16_000),
    ),
  );
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = new TextEncoder();
  bytes.set(text.encode("RIFF"), 0);
  bytes.set(text.encode("WAVEfmt "), 8);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint16(34, 16, true);
  bytes.set(text.encode("data"), 36);
  for (const [index, sample] of samples.entries()) {
    view.setInt16(44 + index * 2, sample, true);
  }
  return bytes;
};

const pause = { hertz: 0, seconds: 1 };
const low = { hertz: 300, seconds: 2 };
const high = { hertz: 900, seconds: 2 };

describe("the test transcription", () => {
  test("names the tones in the order they sound", () => {
    expect(transcribeTones(wavOf([high, pause, low]))).toEqual({
      text: "A tone of 900 hertz. A tone of 300 hertz.",
      duration: 5,
    });
  });

  test("names a tone again when it sounds again", () => {
    expect(transcribeTones(wavOf([low, pause, low])).text).toBe(
      "A tone of 300 hertz. A tone of 300 hertz.",
    );
  });

  test("hears nothing in a pause", () => {
    expect(transcribeTones(wavOf([pause])).text).toBe("");
  });

  test("answers transcription requests and sends every other one on", async () => {
    const sent: string[] = [];
    const answer = answerTranscriptions(async (input) => {
      sent.push(String(input));
      return await Promise.resolve(new Response("sent on"));
    });
    const transcribed = await answer(new URL(MANAGED_TRANSCRIPTION_URLS.eu), {
      method: "POST",
      body: JSON.stringify({
        input_audio: { data: wavOf([low]).toBase64(), format: "wav" },
      }),
    });
    expect(await transcribed.json()).toEqual({
      text: "A tone of 300 hertz.",
      duration: 2,
    });
    expect(sent).toEqual([]);

    const other = await answer("https://service.example/models");
    expect(await other.text()).toBe("sent on");
    expect(sent).toEqual(["https://service.example/models"]);
  });
});
