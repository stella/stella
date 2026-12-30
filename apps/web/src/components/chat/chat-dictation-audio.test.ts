import { Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import {
  classifyMicrophoneAccessError,
  encodeWav,
  mixChannelsToMono,
  transcribeDictationAudio,
} from "@/components/chat/chat-dictation-audio";

describe("encodeWav", () => {
  test("writes a mono 16-bit PCM WAV the transcription route can read", async () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 2]), 16_000);
    const view = new DataView(await wav.arrayBuffer());
    const tag = (offset: number) =>
      new TextDecoder("ascii").decode(new Uint8Array(view.buffer, offset, 4));

    expect(wav.type).toBe("audio/wav");
    expect(view.byteLength).toBe(44 + 8);
    expect([tag(0), tag(8), tag(12), tag(36)]).toEqual([
      "RIFF",
      "WAVE",
      "fmt ",
      "data",
    ]);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(40, true)).toBe(8);
    expect([0, 1, 2, 3].map((i) => view.getInt16(44 + i * 2, true))).toEqual([
      0, 32_767, -32_768, 32_767,
    ]);
  });
});

describe("mixChannelsToMono", () => {
  test("averages channels and caps the output at maxSamples", () => {
    const left = new Float32Array([0.2, 0.4, 0.6, 0.8]);
    const right = new Float32Array([0.6, 0.8, 1, 1]);
    const mono = mixChannelsToMono([left, right], 2);

    expect(mono.length).toBe(2);
    expect(mono[0]).toBeCloseTo(0.4, 5);
    expect(mono[1]).toBeCloseTo(0.6, 5);
  });
});

describe("classifyMicrophoneAccessError", () => {
  test("distinguishes missing microphone from denied permission and other errors", async () => {
    expect(
      classifyMicrophoneAccessError(
        new DOMException("Requested device not found", "NotFoundError"),
      ),
    ).toBe("no-microphone");

    const wrappedNotFound = await Result.tryPromise(async () => {
      throw new DOMException("No device", "DevicesNotFoundError");
    });
    expect(Result.isError(wrappedNotFound)).toBe(true);
    if (Result.isError(wrappedNotFound)) {
      expect(classifyMicrophoneAccessError(wrappedNotFound.error)).toBe(
        "no-microphone",
      );
    }

    expect(
      classifyMicrophoneAccessError(
        new DOMException("Permission denied", "NotAllowedError"),
      ),
    ).toBe("denied");
    expect(
      classifyMicrophoneAccessError(
        new DOMException("Permission denied", "PermissionDeniedError"),
      ),
    ).toBe("denied");
    expect(
      classifyMicrophoneAccessError(
        new DOMException("Media disabled", "SecurityError"),
      ),
    ).toBe("error");
    expect(
      classifyMicrophoneAccessError(
        new DOMException("Hardware error", "NotReadableError"),
      ),
    ).toBe("error");

    const cyclic: { name: string; cause?: unknown } = {
      name: "NotFoundError",
    };
    cyclic.cause = cyclic;
    expect(classifyMicrophoneAccessError(cyclic)).toBe("no-microphone");
    expect(classifyMicrophoneAccessError("unknown")).toBe("error");
  });
});

describe("transcribeDictationAudio", () => {
  const originalAudioContext = Object.getOwnPropertyDescriptor(
    globalThis,
    "OfflineAudioContext",
  );

  const refuseDecoding = (name: string) => {
    Object.defineProperty(globalThis, "OfflineAudioContext", {
      configurable: true,
      value: class {
        async decodeAudioData() {
          return await Promise.reject(new DOMException("Refused", name));
        }
      },
    });
  };

  const transcribe = async (bytes: number) =>
    await transcribeDictationAudio({
      audio: new Blob([new Uint8Array(bytes)], { type: "audio/webm" }),
      context: undefined,
      signal: new AbortController().signal,
    });

  afterEach(() => {
    if (originalAudioContext === undefined) {
      Reflect.deleteProperty(globalThis, "OfflineAudioContext");
      return;
    }
    Object.defineProperty(
      globalThis,
      "OfflineAudioContext",
      originalAudioContext,
    );
  });

  test("a recording of headers alone, or of nothing, is silent", async () => {
    refuseDecoding("EncodingError");

    expect(await transcribe(0)).toEqual({ type: "silent" });
    expect(await transcribe(110)).toEqual({ type: "silent" });
  });

  test("a longer recording that cannot be decoded is an error", async () => {
    refuseDecoding("EncodingError");

    expect((await transcribe(64 * 1024)).type).toBe("error");
  });

  test("any other failure is an error whatever the size", async () => {
    refuseDecoding("NotSupportedError");

    expect((await transcribe(110)).type).toBe("error");
  });
});
