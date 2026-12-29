import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { createColumnWork } from "./column-work";
import {
  type Parting,
  partingsOf,
  sharedWordsBefore,
  type Tokens,
} from "./word-alignment";

const align = (
  holder: Tokens,
  text: Tokens,
  frontWords = 0,
): readonly Parting[] =>
  partingsOf({ frontWords, holder, text, work: createColumnWork() }) ??
  panic("The lists are too long to align");

const runsOf = (partings: readonly Parting[]): number =>
  partings
    .flatMap(({ holder, text }) => [holder, text])
    .filter((run) => run.length > 0).length;

const unmatchedOf = (partings: readonly Parting[]): number =>
  partings.reduce(
    (sum, { holder, text }) => sum + holder.length + text.length,
    0,
  );

/** Words of the holder's front that are matched. */
const frontMatchesOf = (
  partings: readonly Parting[],
  frontWords: number,
): number => {
  const [matched = 0] = sharedWordsBefore({
    partings,
    side: "holder",
    places: [frontWords],
  });
  return matched;
};

type Cost = {
  readonly unmatched: number;
  readonly frontMatches: number;
  readonly runs: number;
};

const NO_ALIGNMENT: Cost = {
  unmatched: Number.POSITIVE_INFINITY,
  frontMatches: 0,
  runs: 0,
};

const cheapest = (costs: readonly Cost[]): Cost => {
  let least = NO_ALIGNMENT;
  for (const cost of costs) {
    const difference = [
      cost.unmatched - least.unmatched,
      cost.frontMatches - least.frontMatches,
      cost.runs - least.runs,
    ].find((more) => more !== 0);
    if (difference !== undefined && difference < 0) {
      least = cost;
    }
  }
  return least;
};

/**
 * The least words unmatched, then the fewest matched in the front, then the
 * fewest runs, over every alignment: each pair of prefixes, by which list the
 * last word was skipped in, if any.
 */
const leastCost = (holder: Tokens, text: Tokens, frontWords: number): Cost => {
  const steps = ["match", "holder", "text"] as const;
  type Step = (typeof steps)[number];
  const costs = new Map<string, Cost>([
    ["0 0 match", { unmatched: 0, frontMatches: 0, runs: 0 }],
  ]);
  const before = (holderAt: number, textAt: number, next: Step): Cost =>
    cheapest(
      steps.map((step) => {
        const cost = costs.get(`${holderAt} ${textAt} ${step}`) ?? NO_ALIGNMENT;
        return next === "match"
          ? {
              unmatched: cost.unmatched,
              frontMatches: cost.frontMatches + (holderAt < frontWords ? 1 : 0),
              runs: cost.runs,
            }
          : {
              unmatched: cost.unmatched + 1,
              frontMatches: cost.frontMatches,
              runs: cost.runs + (step === next ? 0 : 1),
            };
      }),
    );
  for (let holderAt = 0; holderAt <= holder.length; holderAt += 1) {
    for (let textAt = 0; textAt <= text.length; textAt += 1) {
      const here = `${holderAt} ${textAt}`;
      if (
        holderAt > 0 &&
        textAt > 0 &&
        holder[holderAt - 1] === text[textAt - 1]
      ) {
        costs.set(`${here} match`, before(holderAt - 1, textAt - 1, "match"));
      }
      if (holderAt > 0) {
        costs.set(`${here} holder`, before(holderAt - 1, textAt, "holder"));
      }
      if (textAt > 0) {
        costs.set(`${here} text`, before(holderAt, textAt - 1, "text"));
      }
    }
  }
  return cheapest(
    steps.map(
      (step) =>
        costs.get(`${holder.length} ${text.length} ${step}`) ?? NO_ALIGNMENT,
    ),
  );
};

const WORDS: readonly string[] = ["a", "b", "c", "d", "e", "f", "g"];

/** From one word repeated to seven, so ties and scattered words are common. */
const lists = fc.integer({ min: 1, max: WORDS.length }).chain((words) => {
  const word = fc.constantFrom(...WORDS.slice(0, words));
  const list = fc.array(word, { maxLength: 14 });
  return fc.tuple(list, list);
});
/** The lists, and how many words of the holder are its front. */
const listsWithFront = lists.chain(([holder, text]) =>
  fc.tuple(
    fc.constant(holder),
    fc.constant(text),
    fc.integer({ min: 0, max: holder.length }),
  ),
);

test(
  "an alignment matches the most words any can, the fewest in the front, in the fewest runs",
  async () => {
    await assertProperty(
      "an alignment matches the most words any can, the fewest in the front, in the fewest runs",
      fc.property(listsWithFront, ([holder, text, frontWords]) => {
        const partings = align(holder, text, frontWords);
        expect({
          unmatched: unmatchedOf(partings),
          frontMatches: frontMatchesOf(partings, frontWords),
          runs: runsOf(partings),
        }).toEqual(leastCost(holder, text, frontWords));
      }),
      { numRuns: 1000 },
    );
  },
  propertyTestTimeout(30_000),
);

test(
  "between its partings the two lists print the same words",
  async () => {
    await assertProperty(
      "between its partings the two lists print the same words",
      fc.property(listsWithFront, ([holder, text, frontWords]) => {
        const partings = align(holder, text, frontWords);
        let holderAt = 0;
        let textAt = 0;
        for (const parting of partings) {
          expect(holder.slice(holderAt, parting.holderAt)).toEqual(
            text.slice(textAt, parting.textAt),
          );
          holderAt = parting.holderAt + parting.holder.length;
          textAt = parting.textAt + parting.text.length;
          expect(holder.slice(parting.holderAt, holderAt)).toEqual([
            ...parting.holder,
          ]);
          expect(text.slice(parting.textAt, textAt)).toEqual([...parting.text]);
        }
        expect(holder.slice(holderAt)).toEqual(text.slice(textAt));
      }),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(30_000),
);

test(
  "shared words before a place are the words less those skipped before it",
  async () => {
    await assertProperty(
      "shared words before a place are the words less those skipped before it",
      fc.property(
        lists,
        fc.constantFrom("holder" as const, "text" as const),
        ([holder, text], side) => {
          const partings = align(holder, text);
          const list = side === "holder" ? holder : text;
          const skipped = new Set(
            partings.flatMap((parting) => {
              const at = side === "holder" ? parting.holderAt : parting.textAt;
              return parting[side].map((_, nth) => at + nth);
            }),
          );
          const places = Array.from(
            { length: list.length + 1 },
            (_, place) => place,
          );
          expect(sharedWordsBefore({ partings, side, places })).toEqual(
            places.map(
              (place) =>
                list.slice(0, place).filter((_, at) => !skipped.has(at)).length,
            ),
          );
        },
      ),
      { numRuns: 300 },
    );
  },
  propertyTestTimeout(30_000),
);
