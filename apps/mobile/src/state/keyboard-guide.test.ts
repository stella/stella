import { describe, expect, test } from "bun:test";

import { parseKeyboardStatus } from "./keyboard-dictation";
import {
  firstVisit,
  keyboardTrial,
  missingStep,
  parseGuideStatus,
} from "./keyboard-guide";

const jobId = "2d154e5b-c66a-4b79-b9fb-a99796df7704";
const words = "Smlouvu pošlu ještě dnes.";
const receipt = { jobId, at: 101 };
const result = { jobId, outcome: { type: "text", text: words } } as const;
const practice = () => {
  const events: string[] = [];
  const trial = keyboardTrial({
    now: () => 100,
    start: () => true,
    end: () => {
      events.push("closed");
    },
    cancel: (id) => {
      events.push(id);
    },
    notify: (r) => {
      events.push(r);
    },
  });
  trial.open("");
  trial.recording(jobId);
  return { trial, events };
};

describe("keyboard setup", () => {
  test("an old bridge confirms neither installation nor insertion", () => {
    for (const raw of [null, undefined, {}, { added: "yes" }]) {
      const state = parseGuideStatus(raw);
      expect(state.added).toBeUndefined();
      expect(state.selected).toBeUndefined();
      expect(firstVisit(state, true)).toBe(false);
    }
    expect(
      parseKeyboardStatus({ active: false, phase: "ready", keepWarmSeconds: 0 })
        .inserted,
    ).toBeUndefined();
  });
  test("return to just the first missing step", () => {
    const ready = {
      android: true,
      added: true,
      microphone: true,
      selected: true,
      seen: true,
    };
    expect(missingStep(ready)).toBeNull();
    expect(missingStep({ ...ready, selected: false })).toBe("choose");
    expect(missingStep({ ...ready, microphone: false })).toBe("microphone");
    expect(missingStep({ ...ready, added: false })).toBe("keyboard");
    expect(missingStep({ ...ready, android: false, seen: false })).toBe(
      "practice",
    );
    expect(firstVisit({ added: false }, true)).toBe(false);
    expect(firstVisit({ added: true }, false)).toBe(false);
    expect(firstVisit({ added: false }, false)).toBe(true);
  });
});
describe("keyboard trial", () => {
  for (const exit of ["leave", "lock", "fail"] as const) {
    test(`${exit} releases the microphone once and rejects late results`, () => {
      const { trial, events } = practice();
      if (exit === "fail") {
        trial.failedStart(jobId);
      } else {
        trial[exit]();
      }
      trial.leave();
      trial.result(result);
      trial.change(words);
      trial.inserted(receipt);
      expect(events.filter((x) => x === "closed")).toHaveLength(1);
      expect(events).toContain(jobId);
      expect(events).not.toContain("complete");
    });
  }
  test("a receipt cannot complete a new trial after the session ends", () => {
    const { trial, events } = practice();
    trial.result(result);
    trial.inserted(receipt);
    trial.leave();
    trial.open("");
    trial.recording(jobId);
    trial.result(result);
    trial.change(words);
    expect(events).not.toContain("complete");
  });
  test("typing, a stale insertion and a different job do not count", () => {
    const { trial, events } = practice();
    trial.change(words);
    trial.result(result);
    trial.change(`${words} ${words}`);
    trial.inserted(undefined);
    trial.inserted({ ...receipt, at: 50 });
    trial.inserted({ ...receipt, jobId: "previous" });
    expect(events).toEqual(["listening"]);
  });
  test("someone who takes a minute to find the globe can dictate, with a bounded idle window", () => {
    let time = 0;
    let until = 0;
    const events: string[] = [];
    const trial = keyboardTrial({
      now: () => time,
      start: (seconds) => {
        until = time + seconds * 1000;
        return true;
      },
      end: () => {
        until = 0;
      },
      cancel: () => undefined,
      notify: (state) => {
        events.push(state);
      },
    });
    trial.open("");
    time = 60_000;
    expect(until).toBeGreaterThan(time);
    expect(until).toBeLessThanOrEqual(180_000);
    trial.recording(jobId);
    trial.result(result);
    trial.inserted({ jobId, at: time });
    trial.change(words);
    expect(events).toContain("complete");
    expect(until).toBe(0);
    trial.open("");
    time = until;
    trial.timeout();
    expect(events.at(-1)).toBe("expired");
    expect(until).toBe(0);
  });
  test("a recording started before focus is neither counted nor cancelled", () => {
    const { trial, events } = practice();
    trial.leave();
    events.length = 0;
    trial.open("", jobId);
    trial.recording(jobId);
    trial.result(result);
    trial.change(words);
    trial.inserted(receipt);
    trial.leave();
    expect(events).toEqual(["closed"]);
  });
  test("a failed transcription releases the microphone", () => {
    const { trial, events } = practice();
    trial.result({ jobId, outcome: { type: "failed" } });
    expect(events).toEqual(["listening", "closed", "failed"]);
  });
  test("the field may update before the receipt", () => {
    const { trial, events } = practice();
    trial.result(result);
    trial.change(words);
    expect(events).not.toContain("complete");
    trial.inserted(receipt);
    expect(events).toEqual(["listening", "closed", "complete"]);
  });
  test("Paste counts only once the correct words arrive", () => {
    const { trial, events } = practice();
    trial.result(result);
    trial.inserted(receipt);
    trial.change("pošlu");
    expect(events).not.toContain("complete");
    trial.change(words);
    expect(events).toContain("complete");
  });
  test("silence ends the microphone, a retry needs its own result", () => {
    const { trial, events } = practice();
    trial.result({ jobId, outcome: { type: "silent" } });
    expect(events).toEqual(["listening", "closed", "silent"]);
    trial.open("");
    trial.recording("new");
    trial.result(result);
    trial.change(words);
    trial.inserted(receipt);
    expect(events).not.toContain("complete");
  });
});
