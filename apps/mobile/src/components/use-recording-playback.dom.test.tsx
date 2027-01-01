import type { Ref } from "react";

import { afterAll, beforeEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { act, createRef, useImperativeHandle } = await import("react");
const { createRoot } = await import("react-dom/client");
const { stopRecordingPlayback, useRecordingPlayback } =
  await import("@/components/use-recording-playback");

type Playback = ReturnType<typeof useRecordingPlayback>;
type Played = Parameters<Playback["toggle"]>[0];

const recordingOf = (id: string, uris: readonly string[]): Played => ({
  field: "chat",
  id,
  keptAt: 1,
  owner: null,
  recordings: [...uris],
  refused: false,
  refusedAgain: false,
  status: "waiting",
  triedModel: { modelClass: null, modelId: null },
  unbound: false,
  uris: [...uris],
});

const playback = createRef<Playback>();
const Player = ({
  recordings,
  ref,
}: {
  recordings: readonly Played[];
  ref: Ref<Playback>;
}) => {
  const player = useRecordingPlayback(recordings);
  useImperativeHandle(ref, () => player);
  return null;
};
const host = document.createElement("div");
let root = createRoot(host);
const show = (...recordings: readonly Played[]) => {
  act(() => {
    root.render(<Player recordings={recordings} ref={playback} />);
  });
};
const close = () => {
  act(() => {
    root.unmount();
  });
  root = createRoot(host);
};
const pieceEnds = () => {
  act(() => {
    for (const listener of device.playerListeners) {
      listener({ didJustFinish: true });
    }
  });
};
const files = () => device.played.filter((entry) => entry !== "pause");

beforeEach(() => {
  close();
  device.played.length = 0;
  device.audioMode = async () => await Promise.resolve();
});
afterAll(async () => {
  close();
  await unregisterDomEnvironment();
});

test.each([
  { how: "the microphone opens", end: stopRecordingPlayback },
  {
    how: "it is stopped",
    end: () => {
      playback.current?.stop();
    },
  },
  { how: "its screen closes", end: close },
])("a recording about to start stays silent once $how", async ({ end }) => {
  const mode = Promise.withResolvers<undefined>();
  device.audioMode = async () => {
    await mode.promise;
  };
  const recording = recordingOf("a", ["a-0", "a-1"]);
  show(recording);
  await act(async () => {
    const starting = playback.current?.toggle(recording);
    end();
    mode.resolve(undefined);
    await starting;
  });
  expect(files()).toEqual([]);
});

test("of two started at once the later one plays", async () => {
  const first = Promise.withResolvers<undefined>();
  const waits = [first.promise, Promise.resolve(undefined)];
  device.audioMode = async () => {
    await waits.shift();
  };
  const [a, b] = [recordingOf("a", ["a-0"]), recordingOf("b", ["b-0"])];
  show(a, b);
  await act(async () => {
    const earlier = playback.current?.toggle(a);
    await playback.current?.toggle(b);
    first.resolve(undefined);
    await earlier;
  });
  expect(files()).toEqual(["b-0"]);
});

test("a piece transcribed meanwhile is passed over", async () => {
  const recording = recordingOf("a", ["a-0", "a-1", "a-2"]);
  show(recording);
  await act(async () => {
    await playback.current?.toggle(recording);
  });
  // Its second piece came to text, and its recording was deleted.
  show(recordingOf("a", ["a-0", "a-2"]));
  pieceEnds();
  expect(files()).toEqual(["a-0", "a-2"]);
});

test("nothing more plays of a recording that is gone", async () => {
  const recording = recordingOf("a", ["a-0", "a-1"]);
  show(recording);
  await act(async () => {
    await playback.current?.toggle(recording);
  });
  show();
  pieceEnds();
  expect(files()).toEqual(["a-0"]);
});
