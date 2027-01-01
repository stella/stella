import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import en from "@/i18n/langs/en.json";
import { scheduleIdle } from "@/lib/platform/schedule-idle";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const { FakeRecorder, FakeTrack } =
  await import("@/__fixtures__/dictation-recorder");
const { ChatDictationHandoff, DictationHandoff, useDictationHandoff } =
  await import("./dictation-handoff");
const { hasUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { StrictMode, Suspense, use } = await import("react");
const { Editor } = await import("@tiptap/core");
const { default: Document } = await import("@tiptap/extension-document");
const { default: Paragraph } = await import("@tiptap/extension-paragraph");
const { default: Text } = await import("@tiptap/extension-text");
const Pause = ({ pending }: { pending: Promise<undefined> }) => {
  use(pending);
  return null;
};

const { act, cleanup, fireEvent, render, renderHook, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { Textarea } = await import("@stll/ui/textarea");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatComposerDictation, dictationOwnerKey } =
  await import("./chat-composer-dictation");
// Loaded before a test's clock stops, as the first press loads it.
await import("./dictation-session");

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

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const fixture =
  (
    client: InstanceType<typeof QueryClient>,
    editor: InstanceType<typeof Editor> | null,
    send: () => void,
    handoff?: InstanceType<typeof DictationHandoff>,
  ) =>
  (
    threadKey: string,
    organization: string,
    pending?: Promise<undefined>,
    blank = true,
    phase: "idle" | "generating" | "disabled" = "idle",
  ) => (
    <ChatDictationHandoff value={handoff ?? null}>
      <Suspense fallback={<div>{en.chat.dictationTranscribing}</div>}>
        {pending && <Pause pending={pending} />}
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <QueryClientProvider client={client}>
            <TooltipProvider>
              <button type="button">{en.common.close}</button>
              <div data-chat-composer={blank ? "blank" : "draft"}>
                <div data-dictation-recovery="" />
                <div data-slot="composer-frame">
                  <Textarea
                    aria-label="Draft"
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        send();
                      }
                    }}
                  />
                  <ChatComposerDictation
                    blank={blank}
                    key={dictationOwnerKey(organization, threadKey)}
                    context={
                      handoff
                        ? {
                            threadRef: {
                              scope: "global",
                              threadId: toChatThreadId(threadKey),
                            },
                          }
                        : undefined
                    }
                    controller={{
                      editor,
                      focus: () => undefined,
                      setContent: () => undefined,
                    }}
                    disabled={phase === "disabled"}
                    guideAnchorsEnabled={false}
                    isGenerating={phase === "generating"}
                  >
                    <button type="button" onClick={send}>
                      {en.chat.sendPrompt}
                    </button>
                  </ChatComposerDictation>
                </div>
              </div>
            </TooltipProvider>
          </QueryClientProvider>
        </IntlProvider>
      </Suspense>
    </ChatDictationHandoff>
  );

/** Presses the microphone and returns once it records, on a stopped clock. */
const requestMic = async ({
  client = new QueryClient(),
  editor = null,
  send = () => undefined,
  handoff,
  permission = "grant",
}: {
  client?: InstanceType<typeof QueryClient>;
  editor?: InstanceType<typeof Editor> | null;
  send?: () => void;
  handoff?: InstanceType<typeof DictationHandoff>;
  permission?: "grant" | "cancel" | "deny";
} = {}) => {
  asked = Promise.withResolvers<undefined>();
  granted = Promise.withResolvers<undefined>();
  const renderTake = fixture(client, editor, send, handoff);
  const view = render(renderTake("first", "firm"));
  await act(async () => {
    const button = view.getByRole("button", { name: en.chat.dictate });
    button.focus();
    fireEvent.click(button);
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
  expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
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

test("a recording counts as unsaved work from its start until it is deleted", async () => {
  Object.defineProperty(globalThis, "OfflineAudioContext", {
    configurable: true,
    value: class {
      async decodeAudioData() {
        throw new Error("Cannot decode this recording");
      }
    },
  });
  expect(hasUnsavedWork()).toBe(false);
  const { view } = await record();
  expect(hasUnsavedWork()).toBe(true);
  act(() => restoreRealTimers({ advanceMs: 0 }));
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationFinish }));
  expect(hasUnsavedWork()).toBe(true);
  await view.findByRole("button", { name: en.common.tryAgain });
  expect(hasUnsavedWork()).toBe(true);

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: en.common.delete }));
  });
  await view.findByRole("alert");
  fireEvent.click(view.getByRole("button", { name: en.common.delete }));
  await view.findByRole("button", { name: en.chat.dictate });
  expect(hasUnsavedWork()).toBe(false);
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
  expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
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
    expect(view.getByRole("button", { name: en.chat.dictate })).toBeDefined();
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
  const handoff = new DictationHandoff();
  const { view, renderTake, recorder } = await record({ handoff });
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
  handoff.send("first");
  view.rerender(<StrictMode>{renderTake("first", "firm")}</StrictMode>);
  expect(
    view.getByRole("button", { name: en.chat.dictationSave }),
  ).toBeDefined();
  expect(mic).toHaveBeenCalledTimes(1);
  expect(decoded).toEqual([]);
  expect(
    handoff.read({ scope: "global", threadId: toChatThreadId("first") }),
  ).toBeUndefined();
});

const failTake = async (options?: Parameters<typeof requestMic>[0]) => {
  const audio = await import("./chat-dictation-audio");
  const post = spyOn(audio, "transcribeDictationAudio")
    .mockResolvedValueOnce({ type: "error", error: new Error("Offline") })
    .mockResolvedValue({ type: "text", text: "Next." });
  const result = await record(options);
  act(() => restoreRealTimers({ advanceMs: 0 }));
  fireEvent.click(
    result.view.getByRole("button", { name: en.chat.dictationFinish }),
  );
  const retry = await result.view.findByRole("button", {
    name: en.common.tryAgain,
  });
  return { ...result, post, retry };
};

test("a pending take stays with its signed-in person's organization and chat layout", async () => {
  const handoff = new DictationHandoff();
  const { view } = await failTake({ handoff });
  handoff.send("first");
  const thread = {
    scope: "global",
    threadId: toChatThreadId("first"),
  } as const;
  expect(handoff.read(thread)).toBeDefined();
  // The protected app remounts the layout on either identity change.
  for (const organization of ["other", "firm"]) {
    const otherLayout = fixture(
      new QueryClient(),
      null,
      () => undefined,
      new DictationHandoff(),
    );
    view.rerender(
      <StrictMode key={organization}>
        {otherLayout("first", organization)}
      </StrictMode>,
    );
    expect(
      view.queryByRole("button", { name: en.chat.dictationSave }),
    ).toBeNull();
  }
});

test("a recording on its way to its thread counts as unsaved work until it arrives or the chat is left", async () => {
  const layout = renderHook(() => useDictationHandoff());
  const handoff = layout.result.current;
  const { view } = await failTake({ handoff });
  handoff.send("first");
  view.unmount();
  expect(hasUnsavedWork()).toBe(true);
  layout.unmount();
  expect(hasUnsavedWork()).toBe(false);
});

test("a kept recording leaves the field and Enter available for sending", async () => {
  const send = mock(() => undefined);
  const { view, renderTake, retry } = await failTake({ send });
  view.rerender(renderTake("first", "firm", undefined, false));
  const field = view.getByRole("textbox");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(view.getByRole("button", { name: en.chat.sendPrompt })).toBeDefined();
  expect(retry.closest("[data-dictation-recovery]")).not.toBeNull();
  const frame = field.closest('[data-slot="composer-frame"]');
  expect(
    frame?.contains(view.getByRole("button", { name: en.chat.sendPrompt })),
  ).toBe(true);
  expect(frame?.contains(retry)).toBe(false);
  expect(frame?.querySelector("[data-dictation]")).toBeNull();
  expect(document.querySelector("[data-speech-to-field]")).toBeNull();
});

test("retry appends after the current draft without replacing selected text or taking focus back", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [Document, Paragraph, Text],
  });
  try {
    const { view, post, retry } = await failTake({ editor });
    editor.commands.setContent("<p>Typed in the meantime.</p>");
    editor.commands.selectAll();
    const outside = view.getByRole("button", { name: en.common.close });
    outside.focus();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(editor.getText()).toBe("Typed in the meantime. Next."),
    );
    expect(post).toHaveBeenCalledTimes(2);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    expect(document.activeElement === outside).toBe(true);
  } finally {
    editor.destroy();
    host.remove();
  }
});

test("a change of phase never pulls focus from another control", async () => {
  const audio = await import("./chat-dictation-audio");
  spyOn(audio, "transcribeDictationAudio").mockResolvedValue({
    type: "silent",
  });
  const { view } = await record();
  act(() => restoreRealTimers({ advanceMs: 0 }));
  const outside = view.getByRole("button", { name: en.common.close });
  outside.focus();
  fireEvent.click(view.getByRole("button", { name: en.chat.dictationFinish }));
  await view.findByRole("button", { name: en.common.tryAgain });
  expect(document.activeElement === outside).toBe(true);
});

test("a second microphone press keeps the take until deletion is confirmed and only then records again", async () => {
  const mic = spyOn(navigator.mediaDevices, "getUserMedia");
  const { view } = await failTake();
  const press = () =>
    fireEvent.click(view.getByRole("button", { name: en.chat.dictate }));
  press();
  expect(view.getByRole("alert").textContent).toContain(
    en.chat.dictationDelete,
  );
  fireEvent.click(view.getByRole("button", { name: en.common.cancel }));
  expect(
    view.getByRole("button", { name: en.chat.dictationSave }),
  ).toBeDefined();
  press();
  expect(mic).toHaveBeenCalledTimes(1);
  fireEvent.click(view.getByRole("button", { name: en.common.delete }));
  await view.findByRole("button", { name: en.chat.dictationFinish });
  // The person is speaking into the field: a question that appears now leaves
  // the focus alone (`focusUnlessWriting`), and may take it once this ends.
  expect(document.querySelector("[data-speech-to-field]")).not.toBeNull();
  expect(mic).toHaveBeenCalledTimes(2);
});

const signedIn = async () => {
  const { MEMBER_SESSION } =
    await import("@/lib/account/auth-session.test-fixtures");
  const { sessionOptions } = await import("@/lib/auth-query-options");
  const client = new QueryClient();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  return { client, MEMBER_SESSION, sessionOptions };
};

const models = (respond: () => Response) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async (input: RequestInfo | URL) => {
      const url = new URL(new Request(input).url);
      expect(url.pathname).toBe("/v1/dictation/models");
      return respond();
    }, globalThis.fetch),
  );

test.each(["no regional default", "no permission"])(
  "known unavailable dictation (%s) leaves the composer usable without requesting a microphone",
  async (reason) => {
    const { client } = await signedIn();
    const read = models(() =>
      reason === "no regional default"
        ? Response.json({ defaultModelId: null, models: [{ id: "elsewhere" }] })
        : Response.json({ code: "permission_denied" }, { status: 403 }),
    );
    const { dictationUnavailable, warmDictation } =
      await import("./dictation-availability");
    const mic = spyOn(navigator.mediaDevices, "getUserMedia");
    const view = render(
      fixture(client, null, () => undefined)("first", "firm"),
    );
    await waitFor(() => expect(dictationUnavailable(client)).toBe(true));
    await Promise.all(
      Array.from({ length: 10 }, async () => warmDictation(client)),
    );
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      const micButton = view.getByRole("button", { name: en.chat.dictate });
      micButton.focus();
      fireEvent.click(micButton);
      await microtasks(50);
    });
    expect(mic).not.toHaveBeenCalled();
    expect(view.getByRole("status").textContent).toBe(
      en.chat.dictationUnavailable,
    );
    expect(
      document.activeElement ===
        view.getByRole("button", { name: en.chat.dictate }),
    ).toBe(true);
  },
);

// Drain the same idle queue as the composer, including the lazy import.
const afterIdle = async () => {
  await new Promise<void>((resolve) => {
    scheduleIdle(resolve);
  });
  await import("./dictation-availability");
  await microtasks(50);
};

test("only a visible microphone checks availability, once across drafts, turns and two chats", async () => {
  const { client } = await signedIn();
  const read = models(() =>
    Response.json({ defaultModelId: "regional", models: [] }),
  );
  const composer = fixture(client, null, () => undefined);
  const draft = () => composer("first", "firm", undefined, false);
  const busy = () => composer("first", "firm", undefined, true, "generating");
  const empty = () => composer("first", "firm");
  const mic = { name: en.chat.dictate };
  const view = render(draft());
  expect(view.queryByRole("button", mic)).toBeNull();
  await afterIdle();
  expect(read).not.toHaveBeenCalled();
  view.rerender(busy());
  expect(view.queryByRole("button", mic)).toBeNull();
  await afterIdle();
  expect(read).not.toHaveBeenCalled();
  view.rerender(composer("first", "firm", undefined, true, "disabled"));
  expect(isDisabledControl(view.getByRole("button", mic))).toBe(true);
  await afterIdle();
  expect(read).not.toHaveBeenCalled();
  view.rerender(empty());
  expect(isDisabledControl(view.getByRole("button", mic))).toBe(false);
  expect(read).not.toHaveBeenCalled();
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  for (const renderComposer of [
    draft,
    empty,
    draft,
    empty,
    busy,
    empty,
    () => composer("second", "firm"),
  ]) {
    view.rerender(renderComposer());
    await afterIdle();
    expect(read).toHaveBeenCalledTimes(1);
  }
});

test("a slow availability check does not delay recording or show a warning", async () => {
  const { client } = await signedIn();
  const { warmDictation } = await import("./dictation-availability");
  const pending = Promise.withResolvers<Response>();
  const read = models(() => Response.json({})).mockReturnValueOnce(
    pending.promise,
  );
  const warming = warmDictation(client);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  const { recorder, view } = await record({ client });
  expect(recorder.state).toBe("recording");
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByText(en.chat.dictationUnavailable)).toBeNull();
  expect(told).toEqual([]);
  pending.resolve(Response.json({ defaultModelId: null, models: [] }));
  await warming;
  expect(recorder.state).toBe("recording");
  expect(told).toEqual([]);
});

test("another organization never inherits a refusal", async () => {
  const { client, MEMBER_SESSION, sessionOptions } = await signedIn();
  const { dictationUnavailable, warmDictation } =
    await import("./dictation-availability");
  const read = models(() =>
    Response.json({ defaultModelId: null, models: [] }),
  );
  expect(dictationUnavailable(client)).toBe(false);
  await warmDictation(client);
  expect(dictationUnavailable(client)).toBe(true);
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
  });
  expect(dictationUnavailable(client)).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
});

test("an offline availability check rejects but a press records without a warning", async () => {
  const { client } = await signedIn();
  const { dictationUnavailable, warmDictation } =
    await import("./dictation-availability");
  const read = models(() => {
    throw new TypeError("Failed to fetch");
  });
  expect(await rejectionOf(warmDictation(client))).toMatchObject({
    transportKind: "network",
  });
  expect(dictationUnavailable(client)).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  const { recorder, view } = await record({ client });
  expect(recorder.state).toBe("recording");
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByText(en.chat.dictationUnavailable)).toBeNull();
  expect(told).toEqual([]);
});

test("clearing the draft waits a minute after a failed check, but pressing the microphone records at once", async () => {
  const { client } = await signedIn();
  const { warmDictation } = await import("./dictation-availability");
  const read = models(() => {
    throw new TypeError("Failed to fetch");
  });
  const start = Temporal.Now.instant().epochMilliseconds;
  setSystemTime(start);
  try {
    expect(await rejectionOf(warmDictation(client))).toMatchObject({
      transportKind: "network",
    });
    const composer = fixture(client, null, () => undefined);
    const view = render(composer("first", "firm", undefined, false));
    setSystemTime(start + 59_999);
    view.rerender(composer("first", "firm"));
    await afterIdle();
    expect(read).toHaveBeenCalledTimes(1);
    view.unmount();
    const { recorder } = await record({ client });
    expect(recorder.state).toBe("recording");
    expect(told).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    setSystemTime(start + 60_000);
    expect(await rejectionOf(warmDictation(client))).toMatchObject({
      transportKind: "network",
    });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    setSystemTime();
  }
});

test("a later press refreshes a stale refusal without waiting for the server", async () => {
  const { client } = await signedIn();
  const { dictationUnavailable } = await import("./dictation-availability");
  const read = models(() =>
    Response.json({ defaultModelId: null, models: [] }),
  );
  const view = render(fixture(client, null, () => undefined)("first", "firm"));
  await waitFor(() => expect(dictationUnavailable(client)).toBe(true));
  await client.invalidateQueries({ refetchType: "none" });
  const pending = Promise.withResolvers<Response>();
  read.mockReturnValueOnce(pending.promise);
  fireEvent.click(view.getByRole("button", { name: en.chat.dictate }));
  expect(
    (await view.findByText(en.chat.dictationUnavailable)).getAttribute("role"),
  ).toBe("status");
  pending.resolve(
    Response.json({ defaultModelId: "regional", models: [{ id: "regional" }] }),
  );
  await waitFor(() => expect(dictationUnavailable(client)).toBe(false));
  expect(read).toHaveBeenCalledTimes(2);
});
