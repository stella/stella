import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createStartDesk, keptFile } from "../src/transcribe/start-desk";
import type { ReadyFile, StartReadiness } from "../src/transcribe/start-desk";
import type { FileChoice } from "../src/transcribe/transcribe-logic";

const ready = (selection: number): ReadyFile => ({
  status: "ready",
  selection,
  name: `Hearing ${selection}.m4a`,
  format: "M4A",
  durationMs: null,
});
const refused = (selection: number): FileChoice => ({
  status: "refused",
  selection,
  name: `Interview ${selection}.ds2`,
  reason: "dictaphone",
});

const deskWith = (...choices: readonly FileChoice[]) => {
  const desk = createStartDesk();
  for (const choice of choices) {
    desk.send({ type: "fileAnnounced", choice, readiness: "usable" });
  }
  return desk;
};

describe("what the window may start", () => {
  test("a file starts at once, waits for its model or cannot start", () => {
    const announce = (readiness: StartReadiness) => {
      const desk = createStartDesk();
      const start = desk.send({
        type: "fileAnnounced",
        choice: ready(1),
        readiness,
      });
      return { start, notice: desk.getSnapshot().notice };
    };
    expect(announce("usable")).toEqual({
      start: ready(1),
      notice: { type: "none" },
    });
    expect(announce("awaitsModel")).toEqual({
      start: null,
      notice: { type: "kept", file: ready(1) },
    });
    expect(announce("unusable")).toEqual({
      start: null,
      notice: { type: "failed", kept: null },
    });
  });

  test("with stella AI, a refused start keeps the newest file for the user", () => {
    for (const choices of [[ready(1)], [ready(1), ready(2)]]) {
      const desk = deskWith(...choices);
      expect(
        desk.send({
          type: "startFailed",
          destination: "cloud",
          readiness: "usable",
        }),
      ).toBeNull();
      const kept = ready(choices.length);
      expect(desk.getSnapshot().notice).toEqual({ type: "failed", kept });
      expect(desk.send({ type: "keptFileAsked", readiness: "usable" })).toEqual(
        kept,
      );
    }
  });

  test("on this computer, a newer file starts at once after a refused start", () => {
    const failed = {
      type: "startFailed",
      destination: "local",
      readiness: "usable",
    } as const;
    expect(deskWith(ready(1), ready(2)).send(failed)).toEqual(ready(2));
    const alone = deskWith(ready(1));
    expect(alone.send(failed)).toBeNull();
    expect(alone.getSnapshot().notice).toEqual({ type: "failed", kept: null });
  });

  test("a queued file is dropped with whatever makes native code let go of it", () => {
    for (const destination of ["local", "cloud"] as const) {
      for (const letGo of [
        { type: "liveStarted" },
        { type: "sessionEnded" },
        { type: "fileAnnounced", choice: refused(3), readiness: "usable" },
      ] as const) {
        const desk = deskWith(ready(1), ready(2));
        desk.send(letGo);
        const { notice } = desk.getSnapshot();
        expect(
          desk.send({ type: "startFailed", destination, readiness: "usable" }),
        ).toBeNull();
        expect(desk.getSnapshot().notice).toEqual(notice);
        expect(keptFile(notice)).toBeNull();
      }
    }
  });

  test("a choice announced late never replaces a newer one", () => {
    const newer = deskWith(ready(2));
    const before = newer.getSnapshot();
    for (const late of [refused(1), ready(1)]) {
      newer.send({ type: "fileAnnounced", choice: late, readiness: "usable" });
      expect(newer.getSnapshot()).toEqual(before);
    }
  });

  test("a choice announced while a session is shown is already gone", () => {
    const desk = createStartDesk();
    desk.send({ type: "liveStarted" });
    expect(
      desk.send({
        type: "fileAnnounced",
        choice: ready(1),
        readiness: "usable",
      }),
    ).toBeNull();
    expect(desk.getSnapshot().notice).toEqual({ type: "none" });
  });

  test("a failed microphone or start is not mentioned after the session ends", () => {
    const desk = deskWith(refused(1));
    desk.send({ type: "liveAsked" });
    desk.send({ type: "liveFailed" });
    expect(desk.getSnapshot().live).toBe("failed");
    desk.send({ type: "sessionEnded" });
    expect(desk.getSnapshot()).toMatchObject({
      live: "idle",
      notice: { type: "none" },
    });
  });

  // Native code as `transcribe_recording.rs` keeps it. Every announcement
  // and answer travels on its own, so each can arrive after later ones; only
  // a session outlasts the announcements made before it.
  test("a file is offered or started only while native code holds it", async () => {
    const operation = fc.record({
      kind: fc.constantFrom(
        "chooseReady",
        "chooseReady",
        "chooseRefused",
        "deliver",
        "deliver",
        "decideStart",
        "answerStart",
        "askKept",
        "askLive",
        "decideLive",
        "answerLive",
        "finishJob",
        "endSession",
      ),
      pick: fc.nat({ max: 7 }),
      cloud: fc.boolean(),
      works: fc.boolean(),
    });
    const reached = {
      announcedDuringSession: 0,
      announcedLate: 0,
      answeredLate: 0,
      offered: 0,
      queuedFileDropped: 0,
      startedNext: 0,
    };
    await assertProperty(
      "a file is offered or started only while native code holds it",
      fc.property(
        fc.array(operation, { maxLength: 80, size: "max" }),
        (operations) => {
          const desk = createStartDesk();
          const native: {
            selection: number;
            file: number | null;
            job: boolean;
            holdsResult: boolean;
          } = { selection: 0, file: null, job: false, holdsResult: false };
          const wire: {
            announced: FileChoice[];
            start: {
              selection: number;
              cloud: boolean;
              answer: "pending" | "started" | "refused";
            } | null;
            live: "idle" | "pending" | "started" | "refused";
          } = { announced: [], start: null, live: "idle" };
          /** The window has heard all that native code did to its file. */
          const caughtUp = () =>
            wire.announced.length === 0 &&
            wire.live !== "started" &&
            wire.start?.answer !== "started";

          const send = (file: ReadyFile | null, cloud: boolean) => {
            if (file === null) {
              return;
            }
            expect(wire.start).toBeNull();
            if (caughtUp()) {
              expect(native.file).toBe(file.selection);
            }
            wire.start = {
              selection: file.selection,
              cloud,
              answer: "pending",
            };
          };
          const deliver = (pick: number, cloud: boolean, works: boolean) => {
            const [choice] = wire.announced.splice(
              pick % wire.announced.length,
              1,
            );
            if (choice === undefined) {
              return;
            }
            const { newest, phase } = desk.getSnapshot();
            reached.announcedLate += choice.selection < newest ? 1 : 0;
            reached.announcedDuringSession += phase === "session" ? 1 : 0;
            const blocked = cloud ? "awaitsModel" : "unusable";
            send(
              desk.send({
                type: "fileAnnounced",
                choice,
                readiness: works ? "usable" : blocked,
              }),
              cloud,
            );
          };
          const choose = (choiceOf: (selection: number) => FileChoice) => {
            if (native.job || native.holdsResult) {
              return;
            }
            native.selection += 1;
            const choice = choiceOf(native.selection);
            native.file = choice.status === "ready" ? native.selection : null;
            wire.announced.push(choice);
          };

          for (const { kind, pick, cloud, works } of operations) {
            switch (kind) {
              case "chooseReady":
                choose(ready);
                break;
              case "chooseRefused":
                choose(refused);
                break;
              case "deliver":
                if (wire.announced.length > 0) {
                  deliver(pick, cloud, works);
                }
                break;
              case "decideStart":
                if (wire.start?.answer !== "pending") {
                  break;
                }
                if (
                  works &&
                  !native.job &&
                  !native.holdsResult &&
                  native.file === wire.start.selection
                ) {
                  native.job = true;
                  native.holdsResult = true;
                  wire.start.answer = "started";
                } else {
                  wire.start.answer = "refused";
                }
                break;
              case "answerStart": {
                const answered = wire.start;
                if (answered === null || answered.answer === "pending") {
                  break;
                }
                wire.start = null;
                if (answered.answer === "started") {
                  desk.send({ type: "startSucceeded" });
                  break;
                }
                reached.answeredLate +=
                  desk.getSnapshot().held === null ? 1 : 0;
                const next = desk.send({
                  type: "startFailed",
                  destination: answered.cloud ? "cloud" : "local",
                  readiness: "usable",
                });
                reached.startedNext += next === null ? 0 : 1;
                send(next, answered.cloud);
                break;
              }
              case "askKept":
                send(
                  desk.send({ type: "keptFileAsked", readiness: "usable" }),
                  cloud,
                );
                break;
              case "askLive":
                if (wire.live === "idle") {
                  wire.live = "pending";
                  desk.send({ type: "liveAsked" });
                }
                break;
              case "decideLive":
                if (wire.live !== "pending") {
                  break;
                }
                if (native.job || !works) {
                  wire.live = "refused";
                  break;
                }
                native.file = null;
                native.job = true;
                native.holdsResult = true;
                wire.live = "started";
                break;
              case "answerLive": {
                if (wire.live === "refused") {
                  desk.send({ type: "liveFailed" });
                  wire.live = "idle";
                }
                if (wire.live === "started") {
                  const { held, sending } = desk.getSnapshot();
                  reached.queuedFileDropped +=
                    held !== null &&
                    sending !== null &&
                    held.selection !== sending.selection
                      ? 1
                      : 0;
                  desk.send({ type: "liveStarted" });
                  wire.live = "idle";
                }
                break;
              }
              case "finishJob":
                native.job = false;
                break;
              case "endSession":
                if (
                  native.job ||
                  // The view that ends a live recording opens on its answer.
                  wire.live === "started" ||
                  desk.getSnapshot().phase !== "session"
                ) {
                  break;
                }
                while (wire.announced.length > 0) {
                  deliver(pick, cloud, works);
                }
                native.selection += 1;
                native.file = null;
                native.holdsResult = false;
                desk.send({ type: "sessionEnded" });
                break;
              default:
                kind satisfies never;
            }

            if (!caughtUp()) {
              continue;
            }
            const { notice } = desk.getSnapshot();
            const offered = keptFile(notice);
            if (offered !== null) {
              reached.offered += 1;
              expect(native.file).toBe(offered.selection);
            }
            // Nor is a file it holds passed over in silence.
            if (
              native.file !== null &&
              !native.holdsResult &&
              wire.start === null
            ) {
              expect(notice.type).not.toBe("none");
            }
          }
        },
      ),
      { numRuns: 1000 },
    );
    // The histories reach every order this is about.
    for (const [order, times] of Object.entries(reached)) {
      expect({ order, reached: times > 0 }).toEqual({ order, reached: true });
    }
  });
});
