import type { Page } from "@playwright/test";

/** One sound of a recording; 0 hertz is a pause. */
export type Sound = { hertz: number; seconds: number };

const RATE = 16_000;
const HEADER_BYTES = 44;

/**
 * What the test stack's transcription (`apps/api/src/dev/mock-transcription.ts`)
 * answers for a stretch of audio with these tones.
 */
export const spokenTones = (...hertz: readonly number[]) =>
  hertz.map((tone) => `A tone of ${tone} hertz.`).join(" ");

/** A mono 16-bit WAV file of these sounds. */
export const toneRecording = (sounds: readonly Sound[]): Buffer => {
  const samples = sounds.flatMap(({ hertz, seconds }) =>
    Array.from({ length: seconds * RATE }, (_, index) =>
      Math.round(Math.sin((index * hertz * 2 * Math.PI) / RATE) * 16_000),
    ),
  );
  const file = Buffer.alloc(HEADER_BYTES + samples.length * 2);
  file.write("RIFF", 0, "latin1");
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WAVEfmt ", 8, "latin1");
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(RATE, 24);
  file.writeUInt32LE(RATE * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36, "latin1");
  file.writeUInt32LE(samples.length * 2, 40);
  for (const [index, sample] of samples.entries()) {
    file.writeInt16LE(sample, HEADER_BYTES + index * 2);
  }
  return file;
};

/**
 * A microphone that hears these sounds once somebody records, and silence
 * after them. A test browser has no microphone; recording, encoding and
 * sending stay the page's own.
 */
export const connectToneMicrophone = async (
  page: Page,
  sounds: readonly Sound[],
) => {
  let heard = false;
  await page.exposeFunction("microphoneHeardAll", () => {
    heard = true;
  });
  await page.addInitScript((played: readonly Sound[]) => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      await context.resume();
      const microphone = context.createMediaStreamDestination();
      const volume = context.createGain();
      volume.gain.value = 0.5;
      volume.connect(microphone);
      let at = context.currentTime + 0.5;
      for (const { hertz, seconds } of played) {
        if (hertz > 0) {
          const tone = context.createOscillator();
          tone.frequency.value = hertz;
          tone.connect(volume);
          tone.start(at);
          tone.stop(at + seconds);
        }
        at += seconds;
      }
      // A silent source marks the end, after the last tone was recorded.
      const end = context.createConstantSource();
      end.offset.value = 0;
      end.connect(volume);
      end.addEventListener("ended", () => {
        const report: unknown = Reflect.get(window, "microphoneHeardAll");
        if (typeof report === "function") {
          report();
        }
      });
      end.start();
      end.stop(at + 0.5);
      return microphone.stream;
    };
  }, sounds);
  return { heardAll: () => heard };
};
