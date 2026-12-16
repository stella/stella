import { expect, test } from "bun:test";

import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { publishedDecisionIs } from "@/api/lib/case-law/decision-id-read";
import {
  decisionIdOf,
  resolvedDecisionIdForTesting,
} from "@/api/lib/case-law/public-subject";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";

/**
 * Only the resolver makes a resolved id. Each line below must fail to
 * compile; an unused `@ts-expect-error` fails the type check, so one that
 * starts to compile is an error here.
 */
const id = createSafeId<"caseLawDecision">();
const text: string = id;

test("no other id is, or can be asserted to be, a resolved one", () => {
  const attempts = [
    // @ts-expect-error -- an id is not a resolved one
    (): ResolvedDecisionId => id,
    // @ts-expect-error -- nor can a plain string be asserted to be
    () => text as ResolvedDecisionId, // oxlint-disable-line typescript/no-unsafe-type-assertion -- compile-only negative case
    // @ts-expect-error -- nor can an id, here in a list
    () => [id] as ResolvedDecisionId[], // oxlint-disable-line typescript/no-unsafe-type-assertion -- compile-only negative case
    // @ts-expect-error -- and no condition takes one
    () => publishedDecisionIs(id),
    // @ts-expect-error -- a resolved id is read back through `decisionIdOf`
    (): SafeId<"caseLawDecision"> => resolvedDecisionIdForTesting(id),
  ];
  expect(attempts).toHaveLength(5);
});

test("a resolved id keeps the id's value", () => {
  expect(decisionIdOf(resolvedDecisionIdForTesting(id))).toBe(id);
});
