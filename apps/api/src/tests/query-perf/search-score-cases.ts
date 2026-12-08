import { panic } from "better-result";

import {
  SEARCH_CALL_FILTER,
  SEARCH_CALL_INTENT,
  SEARCH_CALL_PAGE,
  SEARCH_CALL_PHRASINGS,
  type SearchCallFilter,
  type SearchCallIntent,
  type SearchCallPage,
  type SearchCallPhrasings,
  type SearchCallShape,
  type SearchCallShapeKey,
  searchCallShapeKey,
} from "@/api/handlers/case-law/decisions/search-call-shape";

import type { SearchCaseLawToolInput } from "./request-surfaces";
import {
  REQUEST_WORK_HITS,
  REQUEST_WORK_HOME,
  REQUEST_WORK_HOME_COURTS,
  REQUEST_WORK_VALUES,
  requestWorkDecisionTypeOf,
  requestWorkDocketOf,
} from "./request-work-seed";
import {
  SEARCH_SCORE_BROAD_TOPIC,
  SEARCH_SCORE_TOPICS,
  searchScoreTopicOf,
} from "./search-score-engine";

/**
 * A case's key: its call's shape, or the shape plus a variant after `+` for a
 * further case of a shape every scorecard already holds.
 */
type SearchScoreCaseKey =
  SearchCallShapeKey | `${SearchCallShapeKey}+${string}`;

/** The shape a case's key names: everything before its variant. */
export const searchScoreCaseShapeKey = (key: string): string =>
  key.split("+", 1).at(0) ?? key;

/**
 * One scorecard case per call shape: the `search_case_law` arguments that make
 * a call of that shape on the request work fixture, and the decisions that
 * answer it. Built from one total record per shape dimension, so a dimension
 * value added to the shape does not compile until it has a case, and the
 * product covers every shape (`search-score.test.ts` checks both).
 */
export type SearchScoreCase = {
  key: SearchScoreCaseKey;
  shape: SearchCallShape;
  /** The measured call's arguments; a deep page adds the first page's cursor. */
  args: SearchCaseLawToolInput;
  /** A deep page reads the first page with this limit, then the next. */
  firstPageLimit: number | null;
  /** Decision ids that answer the call: the planted answers its filters keep. */
  answers: readonly string[];
  /** The one decision a single identifier must rank first. */
  top1: string | null;
};

/** A call's page holds twenty results, the recall cut. */
const SEARCH_SCORE_PAGE_LIMIT = 20;

const hitAt = (index: number) =>
  REQUEST_WORK_HITS.at(index) ?? panic(`No fixture decision ${index}`);

const IDENTIFIER_DECISIONS = [3, 7, 11, 15, 19] as const;

const topicDecisions = (topics: number) =>
  REQUEST_WORK_HITS.flatMap((_hit, index) =>
    index % SEARCH_SCORE_TOPICS.length < topics ? [index] : [],
  );

const topicWord = (topic: number) =>
  (SEARCH_SCORE_TOPICS.at(topic) ?? panic(`No topic ${topic}`))[0];

type IntentCase = { queries: string[]; answers: number[]; top1: number | null };

const INTENT_CASES = {
  identifier: (count) => {
    const named = IDENTIFIER_DECISIONS.slice(0, count);
    return {
      queries: named.map(requestWorkDocketOf),
      answers: [...named],
      top1: count === 1 ? (named.at(0) ?? null) : null,
    };
  },
  term: (count) => ({
    queries: Array.from({ length: count }, (_unused, topic) =>
      topicWord(topic),
    ),
    answers: topicDecisions(count),
    top1: null,
  }),
  phrase: (count) => {
    const [first, second] = searchScoreTopicOf(0);
    return {
      queries: [
        `"${first} ${second}"`,
        ...Array.from({ length: count - 1 }, (_unused, topic) =>
          topicWord(topic + 1),
        ),
      ],
      answers: topicDecisions(count),
      top1: null,
    };
  },
} as const satisfies Record<
  Exclude<SearchCallIntent, typeof SEARCH_CALL_INTENT.provision>,
  (count: number) => IntentCase
>;

const PROVISION = "§ 2910 OZ";
const [HOME_COURT, SECOND_COURT] = REQUEST_WORK_HOME_COURTS;

/**
 * Each filter's arguments and which fixture decisions it keeps. A provision
 * keeps none: the fixture records no provision links.
 */
const FILTER_CASES = {
  none: { args: {}, keeps: () => true },
  court: {
    args: { court: HOME_COURT },
    keeps: (index: number) => hitAt(index).court === HOME_COURT,
  },
  courts: {
    args: { courts: [HOME_COURT, SECOND_COURT] },
    keeps: (index: number) =>
      hitAt(index).court === HOME_COURT || hitAt(index).court === SECOND_COURT,
  },
  provision: { args: { provision: PROVISION }, keeps: () => false },
  other: {
    args: { decision_type: REQUEST_WORK_VALUES.decisionType.hit },
    keeps: (index: number) =>
      requestWorkDecisionTypeOf(index) === REQUEST_WORK_VALUES.decisionType.hit,
  },
} as const satisfies Record<
  SearchCallFilter,
  {
    args: Omit<SearchCaseLawToolInput, "country">;
    keeps: (index: number) => boolean;
  }
>;

const PHRASING_COUNTS = {
  [SEARCH_CALL_PHRASINGS.one]: 1,
  [SEARCH_CALL_PHRASINGS.few]: 3,
  [SEARCH_CALL_PHRASINGS.many]: 5,
} as const satisfies Record<SearchCallPhrasings, number>;

/**
 * A deep page is the second: its first page holds one result per phrasing,
 * so a planted answer is left for the second.
 */
const PAGE_FIRST_LIMITS = {
  [SEARCH_CALL_PAGE.first]: () => null,
  [SEARCH_CALL_PAGE.deep]: (phrasings: number) => phrasings,
} as const satisfies Record<
  SearchCallPage,
  (phrasings: number) => number | null
>;

const caseOf = ({
  shape,
  queries,
  answers,
  top1,
  keeps,
  filterArgs,
  phrasingCount,
}: {
  shape: SearchCallShape;
  queries: string[] | undefined;
  answers: readonly number[];
  top1: number | null;
  keeps: (index: number) => boolean;
  filterArgs: Omit<SearchCaseLawToolInput, "country">;
  phrasingCount: number;
}): SearchScoreCase => {
  const firstPageLimit = PAGE_FIRST_LIMITS[shape.page](phrasingCount);
  return {
    key: searchCallShapeKey(shape),
    shape,
    args: {
      country: REQUEST_WORK_HOME,
      ...(queries === undefined ? {} : { queries }),
      ...filterArgs,
      ...(shape.intent === SEARCH_CALL_INTENT.provision
        ? { provision: PROVISION }
        : {}),
      limit: firstPageLimit ?? SEARCH_SCORE_PAGE_LIMIT,
    },
    firstPageLimit,
    answers: answers.filter(keeps).map((index) => hitAt(index).id),
    top1: top1 === null || !keeps(top1) ? null : hitAt(top1).id,
  };
};

/**
 * A first page of one word naming the broad topic: more candidates than one
 * scan round reaches, folded language versions and rejected decisions among
 * them. It measures how many candidates a ranking reads, so it plants no
 * expected answers.
 */
const broadCase = (): SearchScoreCase => {
  const shape: SearchCallShape = {
    intent: SEARCH_CALL_INTENT.term,
    filter: SEARCH_CALL_FILTER.none,
    phrasings: SEARCH_CALL_PHRASINGS.one,
    page: SEARCH_CALL_PAGE.first,
  };
  return {
    key: `${searchCallShapeKey(shape)}+broad`,
    shape,
    args: {
      country: REQUEST_WORK_HOME,
      queries: [SEARCH_SCORE_BROAD_TOPIC[0]],
      limit: SEARCH_SCORE_PAGE_LIMIT,
    },
    firstPageLimit: null,
    answers: [],
    top1: null,
  };
};

/** Every shape's case, the product of the dimension records, and the variants. */
export const searchScoreCases = (): SearchScoreCase[] => [
  ...shapeCases(),
  broadCase(),
];

const shapeCases = (): SearchScoreCase[] => {
  const cases: SearchScoreCase[] = [];
  for (const page of Object.values(SEARCH_CALL_PAGE)) {
    for (const filter of Object.values(SEARCH_CALL_FILTER)) {
      const { args: filterArgs, keeps } = FILTER_CASES[filter];
      for (const [intent, intentCase] of Object.entries(INTENT_CASES)) {
        for (const phrasings of Object.values(SEARCH_CALL_PHRASINGS)) {
          const phrasingCount = PHRASING_COUNTS[phrasings];
          const { queries, answers, top1 } = intentCase(phrasingCount);
          cases.push(
            caseOf({
              shape: {
                intent: textIntent(intent),
                filter,
                phrasings,
                page,
              },
              queries,
              answers,
              top1,
              keeps,
              filterArgs,
              phrasingCount,
            }),
          );
        }
      }
      if (filter !== SEARCH_CALL_FILTER.provision) {
        cases.push(
          caseOf({
            shape: {
              intent: SEARCH_CALL_INTENT.provision,
              filter,
              phrasings: SEARCH_CALL_PHRASINGS.one,
              page,
            },
            queries: undefined,
            answers: [],
            top1: null,
            keeps,
            filterArgs,
            phrasingCount: 1,
          }),
        );
      }
    }
  }
  return cases;
};

const textIntent = (
  intent: string,
): Exclude<SearchCallIntent, typeof SEARCH_CALL_INTENT.provision> => {
  switch (intent) {
    case SEARCH_CALL_INTENT.identifier:
    case SEARCH_CALL_INTENT.term:
    case SEARCH_CALL_INTENT.phrase:
      return intent;
    default:
      return panic(`Not a text intent: ${intent}`);
  }
};
