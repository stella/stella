import { describe, expect, test } from "bun:test";

import {
  isMicrophoneLevel,
  isMicrophonesSnapshot,
  microphoneChoice,
  selectedMicrophone,
  SYSTEM_DEFAULT,
  testMessage,
} from "../src/mainview/dictation-microphone";

const LISTED = {
  chosen: null,
  chosenMissing: null,
  defaultName: "AirPods Pro 3",
  devices: [{ bluetooth: true, id: "coreaudio:A", name: "AirPods Pro 3" }],
};

const level = (status: string) => ({
  testId: "test-1",
  device: "AirPods Pro 3",
  finished: false,
  levelDb: -30,
  peakDb: -24,
  status,
});

describe("dictation microphone", () => {
  test("no choice selects the system default, which stores no id", () => {
    expect(selectedMicrophone(LISTED)).toBe(SYSTEM_DEFAULT);
    expect(microphoneChoice(SYSTEM_DEFAULT)).toBeNull();
    expect(selectedMicrophone({ ...LISTED, chosen: "coreaudio:A" })).toBe(
      "coreaudio:A",
    );
    expect(microphoneChoice("coreaudio:A")).toBe("coreaudio:A");
  });

  test("the status line says hearing or no sound, nothing while listening", () => {
    expect(testMessage(null)).toBeNull();
    expect(
      testMessage({ ...level("listening"), status: "listening" }),
    ).toBeNull();
    expect(testMessage({ ...level("hearing"), status: "hearing" })).toBe(
      "hearing",
    );
    expect(testMessage({ ...level("silent"), status: "silent" })).toBe(
      "noSound",
    );
    expect(testMessage({ ...level("zeros"), status: "zeros" })).toBe("noSound");
    expect(
      testMessage({ ...level("accessNeeded"), status: "accessNeeded" }),
    ).toBe("noSound");
    expect(testMessage({ ...level("lidClosed"), status: "lidClosed" })).toBe(
      "lidClosed",
    );
  });

  test("only the native side's shapes are accepted", () => {
    expect(isMicrophonesSnapshot(LISTED)).toBe(true);
    expect(isMicrophonesSnapshot({ ...LISTED, devices: [{ id: 1 }] })).toBe(
      false,
    );
    expect(isMicrophonesSnapshot({ ...LISTED, chosen: 3 })).toBe(false);
    expect(isMicrophoneLevel(level("hearing"))).toBe(true);
    expect(isMicrophoneLevel(level("accessNeeded"))).toBe(true);
    expect(isMicrophoneLevel(level("lidClosed"))).toBe(true);
    expect(isMicrophoneLevel(level("loud"))).toBe(false);
    expect(isMicrophoneLevel({ ...level("hearing"), testId: undefined })).toBe(
      false,
    );
    expect(isMicrophoneLevel({ ...level("hearing"), testId: null })).toBe(
      false,
    );
    expect(isMicrophoneLevel({ ...level("hearing"), levelDb: "-3" })).toBe(
      false,
    );
  });
});
