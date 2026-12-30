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

const { Suspense, use } = await import("react");
const { Editor } = await import("@tiptap/core");
const { default: Document } = await import("@tiptap/extension-document");
const { default: Paragraph } = await import("@tiptap/extension-paragraph");
const { default: Text } = await import("@tiptap/extension-text");
const Pause = ({ pending }: { pending: Promise<undefined> }) => {
  use(pending);
  return null;
};

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatComposerDictation, dictationOwnerKey } =
  await import("./chat-composer-dictation");
// Loaded before a test's clock stops, as the first press loads it.
await import("./dictation-session");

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
const requestMic = async ({
  editor = null,
  send = () => undefined,
  permission = "grant",
}: {
  editor?: InstanceType<typeof Editor> | null;
  send?: () => void;
  permission?: "grant" | "cancel" | "deny";
} = {}) => {
  asked = Promise.withResolvers<undefined>();
  granted = Promise.withResolvers<undefined>();
  const renderTake = (
    threadKey: string,
    organization: string,
    pending?: Promise<undefined>,
  ) => (
    <Suspense fallback={<div>{en.chat.dictationTranscribing}</div>}>
      {pending && <Pause pending={pending} />}
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <TooltipProvider>
          <ChatComposerDictation
            blank
            key={dictationOwnerKey(organization, threadKey)}
            context={undefined}
            controller={{
              editor,
              focus: () => undefined,
              setContent: () => undefined,
            }}
            disabled={false}
            guideAnchorsEnabled={false}
            isGenerating={false}
          >
            <button type="button" onClick={send}>
              {en.chat.sendPrompt}
            </button>
          </ChatComposerDictation>
        </TooltipProvider>
      </IntlProvider>
    </Suspense>
  );
  const view = render(renderTake("first", "firm"));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: en.chat.dictate }));
    await import("./dictation-session");
  });
  await asked.promise;
  if (permission === "cancel") {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
  }
  jest.useFakeTimers();
  await act(async () => {
    if (permission === "deny") {
      granted.reject(new DOMException("Denied", "NotAllowedError"));
    } else {
      granted.resolve(undefined);
    }
    await microtasks(50);
  });
  if (permission !== "grant") {
    expect(FakeRecorder.made).toHaveLength(0);
    expect(track.stopped).toBe(permission === "cancel");
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
    view.unmount();
    return null;
  }
  expect(
    view.getByRole("button", { name: en.chat.dictationFinish }),
  ).toBeDefined();
  const recorder = FakeRecorder.made.at(0) ?? panic("Nothing was recorded");
  return { recorder, view, renderTake };
};

const record = async (options?: Parameters<typeof requestMic>[0]) =>
  (await requestMic(options)) ?? panic("Unexpected cancellation");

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
  act(() => restoreRealTimers({ advanceMs: 0 }));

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
  act(() => restoreRealTimers({ advanceMs: 0 }));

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

test.each(["no data", "only headers"])(
  "a recording with %s and no speech shows one explanation, including after retry",
  async (kind) => {
    Object.defineProperty(globalThis, "OfflineAudioContext", {
      configurable: true,
      value: class {
        async decodeAudioData(audio: ArrayBuffer) {
          decoded.push(audio.byteLength);
          throw new DOMException("No audio packet", "EncodingError");
        }
      },
    });
    const { recorder, view } = await record();
    if (kind === "no data") {
      recorder.ondataavailable = null;
    }
    act(() => restoreRealTimers({ advanceMs: 0 }));
    const bytes = kind === "no data" ? 0 : "recorded".length;
    for (const action of [en.chat.dictationFinish, en.common.tryAgain]) {
      fireEvent.click(view.getByRole("button", { name: action }));
      expect(view.queryByRole("alert")).toBeNull();
      expect((await view.findByRole("alert")).textContent).toBe(
        en.chat.dictationSilent,
      );
      expect(view.queryByText(en.chat.dictationKept)).toBeNull();
      expect(told).toEqual([]);
    }
    expect(decoded).toEqual([bytes, bytes]);
  },
);

test("failed dictation keeps the same recording for saving and retry", async () => {
  Object.defineProperty(globalThis, "OfflineAudioContext", {
    configurable: true,
    value: class {
      async decodeAudioData(audio: ArrayBuffer) {
        decoded.push(audio.byteLength);
        throw new Error("Cannot decode this recording");
      }
    },
  });
  const { view } = await record();
  act(() => restoreRealTimers({ advanceMs: 0 }));
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationFinish }));
  const retry = await view.findByRole("button", { name: en.common.tryAgain });
  expect(view.getByRole("button", { name: "Save recording" })).toBeDefined();
  fireEvent.click(retry);
  await waitFor(() => expect(decoded).toEqual([8, 8]));
  expect(FakeRecorder.made).toHaveLength(1);
  expect(view.queryByRole("button", { name: en.chat.dictate })).toBeNull();
  expect(
    await view.findByRole("button", { name: en.common.tryAgain }),
  ).toBeDefined();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: en.common.delete }));
  });
  const dialog = await view.findByRole("alert");
  expect(dialog.textContent).toContain("You haven’t saved it.");
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: en.common.cancel }));
  });
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toBe(en.chat.dictationKept),
  );
  const downloads = await import("@/lib/utils");
  const download = spyOn(downloads, "downloadFile").mockImplementation(
    () => undefined,
  );
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationSave }));
  expect(download).toHaveBeenCalledTimes(1);
  expect(await download.mock.calls[0]?.[0].text()).toBe("recorded");
  expect(download.mock.calls[0]?.[1]).toEndWith(".webm");
  expect(view.getByRole("button", { name: en.common.tryAgain })).toBeDefined();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: en.common.delete }));
  });
  const confirm = await view.findByRole("alert");
  expect(confirm.textContent).not.toContain(en.chat.dictationUnsaved);
  fireEvent.click(view.getByRole("button", { name: en.common.delete }));
  expect(
    await view.findByRole("button", { name: en.chat.dictate }),
  ).toBeDefined();
});

test("Escape drops a short take without starting transcription", async () => {
  const { view, recorder } = await record();
  fireEvent.keyDown(
    view.getByRole("button", { name: en.chat.dictationFinish }),
    { key: "Escape" },
  );
  await advance(1);
  expect(recorder.state).toBe("inactive");
  expect(track.stopped).toBe(true);
  expect(decoded).toEqual([]);
  expect(told).toEqual([]);
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
});

test("after ten seconds Escape offers to keep recording and only explicit discard releases the track", async () => {
  const { view, recorder } = await record();
  await advance(11_000);
  const stop = () =>
    view.getByRole("button", { name: en.chat.dictationFinish });
  fireEvent.keyDown(stop(), { key: "Escape" });
  expect(view.getByRole("alert").textContent).toContain(
    en.chat.dictationDiscardQuestion,
  );
  fireEvent.keyDown(view.getByRole("button", { name: en.chat.dictationKeep }), {
    key: "Escape",
  });
  expect(recorder.state).toBe("recording");
  expect(track.stopped).toBe(false);
  fireEvent.keyDown(stop(), { key: "Escape" });
  fireEvent.click(view.getByRole("button", { name: en.folio.discardChanges }));
  await advance(1);
  expect(track.stopped).toBe(true);
  expect(decoded).toEqual([]);
});

const decodeTake = (length: number) => {
  Object.defineProperty(globalThis, "OfflineAudioContext", {
    configurable: true,
    value: class {
      async decodeAudioData() {
        return {
          length,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array(length),
        };
      }
    },
  });
};

test("a delayed stop over one minute keeps the original without sending a clipped file", async () => {
  decodeTake(960_001);
  const request = spyOn(
    await import("@/lib/capabilities/capability-request"),
    "invokeCapability",
  );
  const downloads = await import("@/lib/utils");
  const download = spyOn(downloads, "downloadFile").mockImplementation(
    () => undefined,
  );
  const { view } = await record();
  act(() => restoreRealTimers({ advanceMs: 0 }));
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationFinish }));
  expect((await view.findByRole("alert")).textContent).toBe(
    en.chat.dictationTooLong,
  );
  expect(view.queryByRole("button", { name: en.common.tryAgain })).toBeNull();
  expect(view.queryByRole("button", { name: en.chat.dictate })).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationSave }));
  expect(await download.mock.calls[0]?.[0].text()).toBe("recorded");
});

test.each(["leaving the chat", "signing out", "changing organization"])(
  "a failed take cannot be replaced or restored after %s",
  async (transition) => {
    const downloads = await import("@/lib/utils");
    const download = spyOn(downloads, "downloadFile").mockImplementation(
      () => undefined,
    );
    Object.defineProperty(globalThis, "OfflineAudioContext", {
      configurable: true,
      value: class {
        async decodeAudioData(audio: ArrayBuffer) {
          decoded.push(audio.byteLength);
          throw new Error("Cannot decode");
        }
      },
    });
    const { view, renderTake } = await record();
    act(() => restoreRealTimers({ advanceMs: 0 }));
    fireEvent.click(
      view.getByRole("button", { name: en.chat.dictationFinish }),
    );
    await view.findByRole("button", { name: en.common.tryAgain });
    expect(view.queryByRole("button", { name: en.chat.dictate })).toBeNull();
    expect(view.getByRole("button", { name: en.common.delete })).toBeDefined();
    expect(
      view.getByRole("button", { name: en.chat.dictationSave }),
    ).toBeDefined();
    switch (transition) {
      case "leaving the chat":
        view.rerender(renderTake("next", "firm"));
        break;
      case "changing organization":
        view.rerender(renderTake("first", "other"));
        break;
      case "signing out":
        view.rerender(<div />);
        break;
    }
    view.rerender(renderTake("first", "firm"));
    expect(
      view.queryByRole("button", { name: en.chat.dictationSave }),
    ).toBeNull();
    expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
    expect(download).not.toHaveBeenCalled();
    expect(FakeRecorder.made).toHaveLength(1);
    expect(decoded).toEqual([8]);
  },
);

test("at 59 seconds Stop transcribes once into the draft without sending a message", async () => {
  const audio = await import("./chat-dictation-audio");
  const post = spyOn(audio, "transcribeDictationAudio").mockResolvedValue({
    type: "text",
    text: "A new sentence.",
  });
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: [Document, Paragraph, Text],
    content: "<p>First line.</p>",
  });
  const send = mock(() => undefined);
  try {
    const { view, recorder } = await record({ editor, send });
    await advance(58_999);
    expect(recorder.state).toBe("recording");
    await advance(1);
    expect(recorder.state).toBe("inactive");
    expect(post).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toBe("First line. A new sentence.");
    expect(send).not.toHaveBeenCalled();
    expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
  } finally {
    editor.destroy();
  }
});

test("reconnecting a suspended composer keeps the failed take without asking for the microphone again", async () => {
  const mic = spyOn(navigator.mediaDevices, "getUserMedia");
  const downloads = await import("@/lib/utils");
  const download = spyOn(downloads, "downloadFile").mockImplementation(
    () => undefined,
  );
  Object.defineProperty(globalThis, "OfflineAudioContext", {
    configurable: true,
    value: class {
      async decodeAudioData() {
        throw new Error("Cannot decode");
      }
    },
  });
  const { view, renderTake } = await record();
  act(() => restoreRealTimers({ advanceMs: 0 }));
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationFinish }));
  await view.findByRole("button", { name: en.chat.dictationSave });
  const gate = Promise.withResolvers<undefined>();
  view.rerender(renderTake("first", "firm", gate.promise));
  expect(view.getByText(en.chat.dictationTranscribing)).toBeDefined();
  view.rerender(renderTake("first", "firm"));
  await act(async () => {
    gate.resolve(undefined);
    await gate.promise;
  });
  expect(view.queryByText(en.chat.dictationTranscribing)).toBeNull();
  expect(mic).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationSave }));
  expect(await download.mock.calls[0]?.[0].text()).toBe("recorded");
});

test("Escape while waiting for microphone permission cancels the recording", async () => {
  await requestMic({ permission: "cancel" });
  expect(told).toEqual([]);
});

test("denied microphone access shows only the permission message", async () => {
  await requestMic({ permission: "deny" });
  expect(told).toEqual([en.chat.dictationDenied]);
});

test("hiding a live microphone stops and retains the take without automatic transcription on return", async () => {
  const mic = spyOn(navigator.mediaDevices, "getUserMedia");
  const { view, renderTake, recorder } = await record();
  act(() => restoreRealTimers({ advanceMs: 0 }));
  const gate = Promise.withResolvers<undefined>();
  view.rerender(renderTake("first", "firm", gate.promise));
  expect(recorder.state).toBe("inactive");
  expect(track.stopped).toBe(true);
  view.rerender(renderTake("first", "firm"));
  await act(async () => {
    gate.resolve(undefined);
    await gate.promise;
  });
  expect(mic).toHaveBeenCalledTimes(1);
  expect(decoded).toEqual([]);
  expect(
    view.getByRole("button", { name: en.chat.dictationSave }),
  ).toBeDefined();
});
