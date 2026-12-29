import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import { acceptedCorpusCopy } from "@/api/lib/legal-search/corpus-index-copy-order";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";

/**
 * The acceptance rule against what the builder emits. Each run plays one
 * decision's history against a model that knows which text is current, builds
 * every copy with the real builder, and asks the rule with nothing but the
 * documents' stored fields.
 */

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v13;
const DECISION_ID = "0198e331-e578-7000-8000-000000000002";
/** Long enough that each paragraph is a passage of its own. */
const FILLER = "The parties briefed the remaining questions. ".repeat(40);

const storedPassage = v.object({
  document_id: v.string(),
  chunk_id: v.string(),
  projection_revision: v.string(),
  epoch: v.number(),
  passage_count: v.number(),
  text: v.string(),
});
type StoredPassage = v.InferOutput<typeof storedPassage>;

const textOf = (content: number, paragraphs: number): string =>
  Array.from(
    { length: paragraphs },
    (_, index) => `Version ${String(content)} part ${String(index)}. ${FILLER}`,
  ).join("\n\n");

type BuildCopyOptions = {
  epoch: number;
  revision: string;
  text: string;
};

/** A copy as the index stores it: the emitted passages' stored fields. */
const buildCopy = ({
  epoch,
  revision,
  text,
}: BuildCopyOptions): StoredPassage[] =>
  buildCaseLawProjectionDocuments({
    manifest: MANIFEST,
    revision: toSafeId<"corpusIndexProjectionIntent">(revision),
    projectionEpoch: BigInt(epoch),
    payload: { text, ast: null },
    input: {
      family: "case_law",
      documentId: DECISION_ID,
      sourceId: "0198e331-e578-7000-8000-000000000003",
      jurisdiction: "USA",
      language: "en",
      documentType: "judgment",
      contentHash: "a".repeat(64),
      redistributionEligible: true,
      redacted: false,
      listingOnly: false,
      retired: false,
      courtSentences: [],
      provisionKeys: [],
      rankingSignals: {
        citationAuthorityBucket: 0,
        languageGroupKey: null,
        languageGroupShared: false,
      },
      vacatedFrom: null,
      caseNumber: "No. 1",
      identifiersOmitted: 0,
      identifiers: [],
      court: "Supreme Court of the United States",
      courtId: "scotus",
      decisionDate: "2021-03-01",
      ecli: null,
      metadata: null,
    },
  }).map((document) => v.parse(storedPassage, document));

/** A revision id of a host whose clock is `skew` steps off. */
const revisionAt = (step: number, skew: number): string =>
  `0198e331-${(1000 + step * 2 + skew).toString(16).padStart(4, "0")}-7000-8000-${step
    .toString(16)
    .padStart(12, "0")}`;

const stepArbitrary = fc.oneof(
  // The text changes, or changes back: either way it is a new epoch.
  fc.record({
    type: fc.constant("change" as const),
    content: fc.nat({ max: 2 }),
    paragraphs: fc.integer({ min: 1, max: 4 }),
  }),
  // The epoch moves for another generation; this one's text stands.
  fc.record({ type: fc.constant("epoch_only" as const) }),
  fc.record({ type: fc.constant("erase" as const) }),
  fc.record({ type: fc.constant("restore" as const) }),
  // One delivery attempt: of what was sent, the index holds `kept` passages,
  // `redelivered` of them twice. Never recorded as applied, it is retried by
  // the next attempt; a late one is simply still there.
  // Weighted, and whole half the time, so that most histories hold copies to
  // choose between; the clocks differ by more than a history is long.
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("deliver" as const),
      skew: fc.integer({ min: -40, max: 40 }),
      kept: fc.option(fc.nat({ max: 3 }), { nil: null, freq: 1 }),
      redelivered: fc.nat({ max: 4 }),
    }),
  },
);

type Step = typeof stepArbitrary extends fc.Arbitrary<infer T> ? T : never;

type Delivered = { text: string; epoch: number; complete: boolean };

const playHistory = (steps: readonly Step[]) => {
  let epoch = 1;
  let text = textOf(0, 2);
  let erased = false;
  let erasedAtEpoch: number | null = null;
  const passages: StoredPassage[] = [];
  const delivered = new Map<string, Delivered>();
  for (const [index, event] of steps.entries()) {
    switch (event.type) {
      case "change": {
        const next = textOf(event.content, event.paragraphs);
        if (next !== text) {
          text = next;
          epoch += 1;
        }
        break;
      }
      case "epoch_only":
        epoch += 1;
        break;
      case "erase":
        if (!erased) {
          erased = true;
          epoch += 1;
          erasedAtEpoch = epoch;
        }
        break;
      case "restore":
        if (erased) {
          erased = false;
          epoch += 1;
        }
        break;
      case "deliver": {
        if (erased) {
          break;
        }
        const revision = revisionAt(index, event.skew);
        const copy = buildCopy({ epoch, revision, text });
        const held = copy.slice(0, event.kept ?? copy.length);
        passages.push(...held, ...held.slice(0, event.redelivered));
        delivered.set(revision, {
          text,
          epoch,
          complete: held.length === copy.length,
        });
        break;
      }
      default:
        event satisfies never;
        panic(`Unhandled step: ${JSON.stringify(event)}`);
    }
  }
  return { passages, delivered, erasedAtEpoch };
};

/**
 * What the model says is current, told by the order things happened in and
 * never by a field: the last complete delivery since the last erasure.
 */
const currentDelivery = ({
  delivered,
  erasedAtEpoch,
}: ReturnType<typeof playHistory>): Delivered | null =>
  [...delivered.values()].findLast(
    ({ complete, epoch }) =>
      complete && (erasedAtEpoch === null || epoch > erasedAtEpoch),
  ) ?? null;

const acceptedOf = (history: ReturnType<typeof playHistory>) => {
  const revision = acceptedCorpusCopy(history);
  return revision === null
    ? null
    : (history.delivered.get(revision) ?? panic("A copy nobody delivered"));
};

test("the accepted copy holds the decision's current text, whole, whatever was delivered around it", async () => {
  await assertProperty(
    "the accepted copy holds the decision's current text, whole, whatever was delivered around it",
    fc.property(
      fc.array(stepArbitrary, { maxLength: 14 }),
      fc.nat({ max: 200 }),
      (steps, turn) => {
        const history = playHistory(steps);
        const current = currentDelivery(history);
        const accepted = acceptedOf(history);
        expect(accepted?.text ?? null).toBe(current?.text ?? null);
        expect(accepted?.complete ?? true).toBe(true);

        // The engine returns passages in no order a reader may rely on.
        const { passages, erasedAtEpoch } = history;
        const at = passages.length === 0 ? 0 : turn % passages.length;
        const turned = [...passages.slice(at), ...passages.slice(0, at)];
        for (const order of [turned, turned.toReversed()]) {
          expect(acceptedCorpusCopy({ passages: order, erasedAtEpoch })).toBe(
            acceptedCorpusCopy(history),
          );
        }
      },
    ),
  );
});

const deliver = (fields: Partial<Extract<Step, { type: "deliver" }>> = {}) =>
  ({
    type: "deliver",
    skew: 0,
    kept: null,
    redelivered: 0,
    ...fields,
  }) as const satisfies Step;
const changeTo = (content: number) =>
  ({ type: "change", content, paragraphs: 2 }) as const satisfies Step;

/** Which delivery, counted from the first, each history ends on. */
const HISTORIES: readonly {
  name: string;
  steps: readonly Step[];
  accepted: number | null;
}[] = [
  {
    name: "a retry at the same epoch, beside the attempt it repeats",
    steps: [deliver(), deliver()],
    accepted: 1,
  },
  {
    name: "a retry at the same epoch, beside an attempt that landed in part",
    steps: [deliver({ kept: 1 }), deliver()],
    accepted: 1,
  },
  {
    name: "an attempt that landed in part, after the one that landed whole",
    steps: [deliver(), deliver({ kept: 1 })],
    accepted: 0,
  },
  {
    name: "a copy delivered twice, passage for passage",
    steps: [deliver({ redelivered: 4 })],
    accepted: 0,
  },
  {
    name: "a copy short of one passage and long of another",
    steps: [deliver({ kept: 1, redelivered: 1 })],
    accepted: null,
  },
  {
    name: "a correction written by a host whose clock is behind",
    steps: [deliver({ skew: 9 }), changeTo(1), deliver({ skew: -9 })],
    accepted: 1,
  },
  {
    name: "a correction taken back, with the corrected copy still in place",
    steps: [
      deliver(),
      changeTo(1),
      deliver({ skew: 9 }),
      changeTo(0),
      deliver({ skew: -9 }),
    ],
    accepted: 2,
  },
  {
    name: "an epoch another generation moved, with no new copy here",
    steps: [deliver(), { type: "epoch_only" }],
    accepted: 0,
  },
  {
    name: "an erasure, with the erased copy still in place",
    steps: [deliver(), { type: "erase" }],
    accepted: null,
  },
  {
    name: "a restoration under the text it had before",
    steps: [
      deliver({ skew: 9 }),
      { type: "erase" },
      { type: "restore" },
      deliver({ skew: -9 }),
    ],
    accepted: 1,
  },
];

test.each(HISTORIES)("$name", ({ steps, accepted }) => {
  const history = playHistory(steps);
  expect(acceptedCorpusCopy(history)).toBe(
    accepted === null
      ? null
      : ([...history.delivered.keys()].at(accepted) ??
          panic("The history has no such delivery")),
  );
});

test("a copy is accepted only above the erasure's epoch, not at it", () => {
  const revision = revisionAt(0, 0);
  const passages = buildCopy({ epoch: 3, revision, text: textOf(0, 2) });
  expect(
    [2, 3, 4].map((erasedAtEpoch) =>
      acceptedCorpusCopy({ passages, erasedAtEpoch }),
    ),
  ).toEqual([revision, null, null]);
});

test("a copy whose passages disagree about it, and passages of two decisions, are refused", () => {
  const [
    first = panic("The copy has no passage"),
    second = panic("The copy has one passage"),
  ] = buildCopy({
    epoch: 3,
    revision: revisionAt(0, 0),
    text: textOf(0, 2),
  });
  const accept = (other: StoredPassage) => () =>
    acceptedCorpusCopy({ passages: [first, other], erasedAtEpoch: null });
  expect(accept(second)).not.toThrow();
  expect(accept({ ...second, epoch: 4 })).toThrow("disagree");
  expect(accept({ ...second, passage_count: 9 })).toThrow("disagree");
  expect(accept({ ...second, document_id: "another" })).toThrow(
    "two decisions",
  );
});
