import { expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { canEndCopy } from "./unsaved-copy-decision";

const event = fc.record({
  kind: fc.constantFrom(
    "save",
    "checkpoint",
    "replay",
    "unchanged",
    "delete",
    "second tab",
    "other column",
  ),
  revision: fc.integer({ min: 1, max: 8 }),
});

test("older events never end newer copies", () => {
  assertProperty(
    "older events never end newer copies",
    fc.property(fc.array(event, { minLength: 10, maxLength: 80 }), (events) => {
      const source = { sessionId: "first", propertyId: "main" };
      let held = 1;
      for (const { kind, revision } of events) {
        if (kind === "save") {
          held = Math.max(held, revision);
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
                sessionId: kind === "second tab" ? "second" : source.sessionId,
                propertyId:
                  kind === "other column" ? "other" : source.propertyId,
                noop: kind === "replay" || kind === "unchanged",
                revision,
              },
        );
        const allowed =
          (kind === "delete" && revision === held) ||
          (kind === "checkpoint" && revision >= held);
        expect(ends).toBe(allowed);
        if (ends) {
          held = 0;
        }
      }
    }),
  );
});
