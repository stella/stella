import { expect, test } from "bun:test";
import * as v from "valibot";

import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";

import {
  encodeFullOutputReference,
  FULL_OUTPUT_REFERENCE_FILE,
  type FullOutputReferencePhase,
  readFullOutputReference,
  recordedInCurrentForm,
  rerecordFullOutputFrames,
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

const identityOf = (cell: number) =>
  `00000000-0000-7000-8000-${(1000 + cell).toString(16).padStart(12, "0")}`;

const outputSchema = v.looseObject({
  wireResponse: v.optional(v.looseObject({})),
  web: v.optional(
    v.array(
      v.looseObject({
        html: v.string(),
        hydrated: v.boolean(),
        annotated: v.boolean(),
      }),
    ),
  ),
});
type Output = v.InferOutput<typeof outputSchema>;
const asOutput = (value: unknown): Output => v.parse(outputSchema, value);

/** A recorded output as the current reader returns it with new styling: the
 *  response fields in their current form, the window of a whole read, and
 *  every `class` value different. The oracle reads all of it as equal. */
const restyled = (value: unknown): Output => {
  const output = asOutput(structuredClone(recordedInCurrentForm(value)));
  if (output.wireResponse !== undefined) {
    output.wireResponse["documentWindow"] = {
      kind: DOCUMENT_WINDOW_KIND.whole,
    };
  }
  for (const view of output.web ?? []) {
    view.html = view.html.replaceAll(' class="', ' class="restyled ');
  }
  return output;
};

test("re-recording an unchanged rendering rewrites no byte and never reads a supplemented frame", async () => {
  const reference = await readFullOutputReference();
  const scopes = new Map(
    reference.entries.map(({ cell, phase, scope }) => [
      `${cell}:${phase}`,
      scope,
    ]),
  );
  const read: string[] = [];
  const frames = rerecordFullOutputFrames(reference, {
    identityOf,
    currentOutputOf: (cell: number, phase: FullOutputReferencePhase) => {
      read.push(`${cell}:${phase}`);
      return restyled(reference.require(cell, phase, identityOf(cell)).value);
    },
  });
  expect(read.filter((key) => scopes.get(key) !== "preserve")).toEqual([]);
  expect(read.length).toBeGreaterThan(0);
  expect(encodeFullOutputReference(frames, reference.hydrations)).toBe(
    await Bun.file(FULL_OUTPUT_REFERENCE_FILE).text(),
  );
});

test("a compared change rewrites only its own web view", async () => {
  const reference = await readFullOutputReference();
  const target = reference.entries.find(
    ({ cell, phase, scope }) =>
      scope === "preserve" &&
      (asOutput(reference.require(cell, phase, identityOf(cell)).value).web
        ?.length ?? 0) > 1,
  );
  if (target === undefined) {
    throw new Error("Expected a preserved frame with several web views");
  }
  const changed = (value: unknown) => {
    const output = restyled(value);
    const view = output.web?.at(-1);
    if (view === undefined) {
      throw new Error("Expected a web view");
    }
    view.html = view.html.replace("<p", '<p data-changed=""');
    return output;
  };
  const frames = rerecordFullOutputFrames(reference, {
    identityOf,
    currentOutputOf: (cell, phase) => {
      const recorded = reference.require(cell, phase, identityOf(cell)).value;
      return cell === target.cell && phase === target.phase
        ? changed(recorded)
        : restyled(recorded);
    },
  });
  for (const frame of frames) {
    const recorded = reference.require(
      frame.cell,
      frame.phase,
      frame.identity,
    ).value;
    if (frame.cell !== target.cell || frame.phase !== target.phase) {
      expect(frame.value).toEqual(recorded);
      continue;
    }
    const before = asOutput(recorded).web ?? [];
    const after = asOutput(frame.value).web ?? [];
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(after.at(-1)?.html).toContain('<p data-changed=""');
    expect(after.at(-1)?.html).toContain(' class="restyled ');
    expect({ ...asOutput(frame.value), web: [] }).toEqual({
      ...asOutput(recorded),
      web: [],
    });
  }
});
