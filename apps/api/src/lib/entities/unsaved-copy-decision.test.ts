import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { canEndCopy, copyWriteDecision } from "./unsaved-copy-decision";

const event = fc.record({
  kind: fc.constantFrom(
    "save",
    "checkpoint",
    "replay",
    "unchanged",
    "delete",
    "second tab",
    "other column",
    "replace session",
    "start hold",
    "release hold",
  ),
  revision: fc.integer({ min: 1, max: 8 }),
});

test("older events never end newer copies", async () => {
  await assertProperty(
    "older events never end newer copies",
    fc.property(fc.array(event, { minLength: 10, maxLength: 80 }), (events) => {
      let session = 0;
      let activeHold = false;
      const source = { sessionId: "0", propertyId: "main" };
      let held = 1;
      const retained: number[] = [];
      for (const { kind, revision } of events) {
        if (kind === "start hold" || kind === "release hold") {
          activeHold = kind === "start hold";
          continue;
        }
        if (kind === "replace session") {
          session++;
          continue;
        }
        if (kind === "save") {
          const atCapacity = retained.length >= 2;
          const decision = copyWriteDecision({
            revision,
            current: held || undefined,
            held: activeHold,
            atCapacity,
          });
          if (held && revision <= held) {
            expect(decision).toBe("replay");
          } else if (held) {
            expect(decision).toBe(activeHold ? "preserve" : "replace");
            if (decision === "preserve") {
              retained.push(held);
            }
          } else {
            expect(decision).toBe(
              atCapacity && !activeHold ? "full" : "insert",
            );
          }
          if (decision !== "full" && decision !== "replay") {
            source.sessionId = String(session);
            held = revision;
          }
          continue;
        }
        if (held === 0) {
          continue;
        }
        const ends = canEndCopy(
          { ...source, revision: held },
          kind === "delete"
            ? { reason: "deleted", revision }
            : {
                reason: "checkpointed",
                sessionId: kind === "second tab" ? "second" : String(session),
                propertyId:
                  kind === "other column" ? "other" : source.propertyId,
                noop: kind === "replay" || kind === "unchanged",
                revision,
              },
        );
        const allowed =
          (kind === "delete" && revision === held) ||
          (kind === "checkpoint" &&
            String(session) === source.sessionId &&
            revision >= held);
        expect(ends).toBe(allowed);
        if (ends && !activeHold) {
          held = 0;
        }
      }
    }),
  );
});
