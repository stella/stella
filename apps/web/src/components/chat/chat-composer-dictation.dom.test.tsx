import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import en from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatComposerDictation } = await import("./chat-composer-dictation");
// Loaded before a test's clock stops, as the first press loads it.
await import("./chat-dictation-audio");

/** A microphone track as the page meets one; the test mutes and ends it. */
class FakeTrack extends EventTarget {
  readonly kind = "audio";
  muted = false;
  stopped = false;

  mute() {
    this.muted = true;
    this.dispatchEvent(new Event("mute"));
  }

  unmute() {
    this.muted = false;
    this.dispatchEvent(new Event("unmute"));
  }

  stop() {
    this.stopped = true;
  }
}

class FakeRecorder {
  static readonly made: FakeRecorder[] = [];
  mimeType = "audio/webm";
  state: RecordingState = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor() {
    FakeRecorder.made.push(this);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["recorded"]) });
      this.onstop?.();
    });
  }
}

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);
const originalRecorder = Object.getOwnPropertyDescriptor(
  globalThis,
  "MediaRecorder",
);
const originalAudioContext = Object.getOwnPropertyDescriptor(
  globalThis,
  "OfflineAudioContext",
);

/** The recordings handed to the decoder, which is where a transcription starts. */
let decoded: number[] = [];
let track = new FakeTrack();
/** The page asked for the microphone; it gets it once `granted` settles. */
let asked = Promise.withResolvers<undefined>();
let granted = Promise.withResolvers<undefined>();
/** The titles of the messages shown. */
let told: unknown[] = [];

beforeEach(() => {
  decoded = [];
  track = new FakeTrack();
  FakeRecorder.made.length = 0;
  told = [];
  spyOn(stellaToast, "add").mockImplementation(({ title }) => {
    told.push(title);
    return "toast";
  });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        asked.resolve(undefined);
        await granted.promise;
        return {
          getAudioTracks: () => [track],
          getTracks: () => [track],
        };
      },
    },
  });
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: FakeRecorder,
  });
  Object.defineProperty(globalThis, "OfflineAudioContext", {
    configurable: true,
    value: class {
      async decodeAudioData(audio: ArrayBuffer) {
        decoded.push(audio.byteLength);
        await Promise.withResolvers<undefined>().promise;
      }
    },
  });
});

const restore = (
  target: object,
  name: string,
  descriptor: PropertyDescriptor | undefined,
) => {
  if (descriptor === undefined) {
    Reflect.deleteProperty(target, name);
    return;
  }
  Object.defineProperty(target, name, descriptor);
};

afterEach(() => {
  act(() => restoreRealTimers());
  cleanup();
  mock.restore();
  restore(navigator, "mediaDevices", originalMediaDevices);
  restore(globalThis, "MediaRecorder", originalRecorder);
  restore(globalThis, "OfflineAudioContext", originalAudioContext);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Lets the steps that wait on nothing but each other run. */
const microtasks = async (turns: number): Promise<void> => {
  if (turns > 0) {
    await Promise.resolve();
    await microtasks(turns - 1);
  }
};

const advance = async (ms: number) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });
};

/** Presses the microphone and returns once it records, on a stopped clock. */
const record = async () => {
  asked = Promise.withResolvers<undefined>();
  granted = Promise.withResolvers<undefined>();
  const view = render(
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <TooltipProvider>
        <ChatComposerDictation
          blank
          context={undefined}
          controller={{
            editor: null,
            focus: () => undefined,
            setContent: () => undefined,
          }}
          disabled={false}
          guideAnchorsEnabled={false}
          isGenerating={false}
        >
          <button type="button">{en.chat.sendPrompt}</button>
        </ChatComposerDictation>
      </TooltipProvider>
    </IntlProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: en.chat.dictate }));
  await act(async () => await asked.promise);
  jest.useFakeTimers();
  await act(async () => {
    granted.resolve(undefined);
    await microtasks(50);
  });
  expect(
    view.getByRole("button", { name: en.chat.dictationFinish }),
  ).toBeDefined();
  const recorder = FakeRecorder.made.at(0) ?? panic("Nothing was recorded");
  return { recorder, view };
};

test("a microphone muted before the recording is told once, and recording goes on", async () => {
  track.muted = true;
  const { recorder } = await record();

  await advance(900);
  expect(told).toEqual([]);
  await advance(5000);

  expect(told).toEqual([en.chat.dictationMicrophoneMuted]);
  expect(recorder.state).toBe("recording");
  expect(track.stopped).toBe(false);
});

test("a mute is told only past the grace period, and each long one again", async () => {
  await record();

  track.mute();
  await advance(900);
  track.unmute();
  await advance(5000);
  expect(told).toEqual([]);

  track.mute();
  await advance(1100);
  track.unmute();
  track.mute();
  await advance(1100);
  expect(told).toEqual([
    en.chat.dictationMicrophoneMuted,
    en.chat.dictationMicrophoneMuted,
  ]);
});

test("a microphone that is gone is told, and what it recorded is transcribed", async () => {
  const { recorder } = await record();

  track.mute();
  await act(async () => {
    track.dispatchEvent(new Event("ended"));
    await Promise.resolve();
  });
  await advance(5000);
  act(() => restoreRealTimers());

  expect(recorder.state).toBe("inactive");
  expect(told).toEqual([en.chat.dictationMicrophoneEnded]);
  await waitFor(() => expect(decoded).toEqual(["recorded".length]));
});

test("a dictation that was left or finished tells nothing", async () => {
  const left = await record();
  track.mute();
  left.view.unmount();
  track.dispatchEvent(new Event("ended"));
  await advance(5000);
  expect(told).toEqual([]);
  expect(track.stopped).toBe(true);
  expect(decoded).toEqual([]);
  act(() => restoreRealTimers());

  FakeRecorder.made.length = 0;
  track = new FakeTrack();
  const finished = await record();
  track.mute();
  await act(async () => {
    fireEvent.click(
      finished.view.getByRole("button", { name: en.chat.dictationFinish }),
    );
    await Promise.resolve();
  });
  await advance(5000);
  expect(told).toEqual([]);
});
