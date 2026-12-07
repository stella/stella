import { expect, test } from "bun:test";

import {
  encodeFullOutputReference,
  FULL_OUTPUT_REFERENCE_FILE,
  readFullOutputReference,
} from "./body-resolution-full-reference";

const IDENTITY = "00000000-0000-7000-8000-0000000003e8";

test("re-encoding the decoded full outputs reproduces the recorded file byte for byte", async () => {
  const reference = await readFullOutputReference();
  const frames = reference.entries.map(({ cell, phase, scope }) => {
    const identity = `00000000-0000-7000-8000-${(1000 + cell).toString(16).padStart(12, "0")}`;
    return {
      cell,
      phase,
      scope,
      identity,
      value: reference.require(cell, phase, identity).value,
    };
  });
  expect(encodeFullOutputReference(frames, reference.hydrations)).toBe(
    await Bun.file(FULL_OUTPUT_REFERENCE_FILE).text(),
  );
});

test("the encoder stores each value once and the decision identity as the token", () => {
  const shared = { html: `<p id="${IDENTITY}">Same sentence.</p>` };
  const encoded: unknown = JSON.parse(
    encodeFullOutputReference(
      [
        {
          cell: 0,
          phase: "stored",
          scope: "preserve",
          identity: IDENTITY,
          value: shared,
        },
        {
          cell: 0,
          phase: "hydrated",
          scope: "preserve",
          identity: IDENTITY,
          value: { ...shared },
        },
      ],
      new Map([[0, 1]]),
    ),
  );
  expect(encoded).toEqual({
    version: 1,
    identityToken: "@@DECISION_ID@@",
    frames: [
      [0, "stored", 1, "preserve"],
      [0, "hydrated", 1, "preserve"],
    ],
    nodes: [
      ["v", '<p id="@@DECISION_ID@@">Same sentence.</p>'],
      ["o", [["html", 0]]],
    ],
    hydrations: [[0, 1]],
  });
});
