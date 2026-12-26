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
import {
  encodeReviewReference,
  readBodyResolutionReviewReference,
  rerecordReviewFrames,
  REVIEW_REFERENCE_FILE,
} from "./body-resolution-review-reference";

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
  rawResponse: v.optional(v.looseObject({ fulltext: v.nullish(v.string()) })),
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

test("re-recording an unchanged rendering rewrites no byte and reads a supplemented frame only where it showed text", async () => {
  const reference = await readFullOutputReference();
  const read: string[] = [];
  const frames = rerecordFullOutputFrames(reference, {
    identityOf,
    currentOutputOf: (cell: number, phase: FullOutputReferencePhase) => {
      read.push(`${cell}:${phase}`);
      return restyled(reference.require(cell, phase, identityOf(cell)).value);
    },
  });
  const supplementedRead = reference.entries.filter(
    ({ cell, phase, scope }) =>
      scope === "supplemented" && read.includes(`${cell}:${phase}`),
  );
  expect(supplementedRead.length).toBeGreaterThan(0);
  for (const { cell, phase } of supplementedRead) {
    expect(
      asOutput(reference.require(cell, phase, identityOf(cell)).value)
        .rawResponse?.fulltext ?? "",
    ).not.toBe("");
  }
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

test("a re-record takes nothing but web views from a supplemented or a review frame", async () => {
  // A current output that differs in every field: only `web` may be taken.
  const elsewhere = {
    documentState: "changed",
    mcp: "changed",
    mobile: "changed",
    rawResponse: "changed",
    web: [{ annotated: false, html: "<p>changed</p>", hydrated: false }],
    wireResponse: "changed",
  };
  const reference = await readFullOutputReference();
  const supplemented = rerecordFullOutputFrames(reference, {
    identityOf,
    currentOutputOf: () => elsewhere,
  }).filter(({ scope }) => scope === "supplemented");
  const taken = supplemented.filter(({ cell, identity, phase, value }) => {
    const recorded = asOutput(reference.require(cell, phase, identity).value);
    const after = asOutput(value);
    expect({ ...after, web: [] }).toEqual({ ...recorded, web: [] });
    return after.web?.at(0)?.html === "<p>changed</p>";
  });
  expect(taken.length).toBeGreaterThan(0);
  expect(taken.length).toBeLessThan(supplemented.length);

  const review = await readBodyResolutionReviewReference();
  expect(encodeReviewReference(review.frames)).toBe(
    await Bun.file(REVIEW_REFERENCE_FILE).text(),
  );
  const rerecorded = rerecordReviewFrames(review.frames, () => elsewhere);
  const withoutWebViews = (frames: typeof review.frames): unknown[] =>
    frames.map((frame) => ({
      ...frame,
      output:
        typeof frame.output === "object" && frame.output !== null
          ? { ...frame.output, web: [] }
          : frame.output,
    }));
  const textParity = (frames: typeof review.frames): unknown[] =>
    frames.filter(({ scope }) => scope === "text-parity");
  expect(withoutWebViews(rerecorded)).toEqual(withoutWebViews(review.frames));
  expect(textParity(rerecorded)).toEqual(textParity(review.frames));
});
