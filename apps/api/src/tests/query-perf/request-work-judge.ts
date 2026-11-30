import {
  type DimensionCaseName,
  MAXIMUM_LIST_CASES,
} from "./request-surface-definition";

type JudgedStatement = {
  text: string;
  sharedBlocks: number;
  /** Index scan nodes times the loops each ran. */
  indexDescents: number;
};

/**
 * A statement whose only growth is the depth of the indexes it descends:
 * named by the start of its text, with the descents its plan makes.
 */
export type DescentAllowance = { prefix: string; indexDescents: number };

/**
 * Pages one statement may read at 2N beyond what it read at N. Two, because
 * a bounded read still moves as the corpus doubles: the index it descends
 * can gain a level, or its range can end across one more leaf, and the
 * planner can trade one bounded point-lookup plan for another. A read that
 * walks a rejected population grows by that population's pages instead,
 * which the fixture keeps hundreds of times above this.
 *
 * Do not raise it. A real case that needs more is listed by name in the
 * shrink-only allowance ledger, with its reason. Statement counts take no slack: a
 * request issues the same statements, text for text, at both sizes, so no
 * slack can hide a statement added per row.
 */
const STATEMENT_GROWTH_SLACK_PAGES = 2;

/**
 * Pages a descent-allowed statement may gain per index descent: the one
 * level an index gains as the corpus doubles. Fixed here, not in the
 * ledger, so an allowance names how many descents, never how much each.
 */
const PAGES_PER_INDEX_DESCENT = 1;

/**
 * Why a request's statements read more at 2N than at N, or nothing. The
 * request must issue exactly the same statements at both sizes, as many of
 * each text; statements of one text are compared in order of their pages,
 * so concurrent statements may interleave freely.
 */
const corpusGrowth = (
  {
    statementsAtN,
    statementsAt2N,
  }: Pick<JudgedRequest, "statementsAtN" | "statementsAt2N">,
  descents: DescentAllowance | undefined,
): string[] => {
  if (statementsAtN.length !== statementsAt2N.length) {
    return [
      `issues ${String(statementsAtN.length)} statements at N and ${String(statementsAt2N.length)} at 2N`,
    ];
  }
  const pagesByText = (statements: readonly JudgedStatement[]) => {
    const byText = new Map<string, number[]>();
    for (const { text, sharedBlocks } of statements) {
      byText.set(text, [...(byText.get(text) ?? []), sharedBlocks]);
    }
    return byText;
  };
  const named = (text: string) =>
    descents !== undefined && text.startsWith(descents.prefix);
  const descentViolations = (allowance: DescentAllowance) => {
    const statements = [...statementsAtN, ...statementsAt2N];
    const mismatched = statements
      .filter(
        ({ text, indexDescents }) =>
          named(text) && indexDescents !== allowance.indexDescents,
      )
      .map(
        ({ text, indexDescents }) =>
          `descends indexes ${String(indexDescents)} times, its allowance names ${String(allowance.indexDescents)}: ${text.slice(0, 80)}`,
      );
    return statements.some(({ text }) => named(text))
      ? mismatched
      : ["no statement starts as its descent allowance names"];
  };
  const slackOf = (text: string) =>
    named(text) && descents !== undefined
      ? descents.indexDescents * PAGES_PER_INDEX_DESCENT
      : STATEMENT_GROWTH_SLACK_PAGES;
  const atN = pagesByText(statementsAtN);
  const at2N = pagesByText(statementsAt2N);
  const vanished = [...atN.keys()]
    .filter((text) => !at2N.has(text))
    .map(
      (text) =>
        `runs a statement a different number of times: ${text.slice(0, 80)}`,
    );
  return [
    ...(descents === undefined ? [] : descentViolations(descents)),
    ...vanished,
    ...[...at2N].flatMap(([text, pages]) => {
      const before = (atN.get(text) ?? []).toSorted((a, b) => a - b);
      const after = pages.toSorted((a, b) => a - b);
      if (before.length !== after.length) {
        return [
          `runs a statement a different number of times: ${text.slice(0, 80)}`,
        ];
      }
      return after.flatMap((pagesAt2N, index) => {
        const pagesAtN = before.at(index) ?? 0;
        return pagesAt2N > pagesAtN + slackOf(text)
          ? [
              `${String(pagesAtN)} → ${String(pagesAt2N)} pages: ${text.slice(0, 80)}`,
            ]
          : [];
      });
    }),
  ];
};

/** One measured request at both corpus sizes, as the gate judges it. */
export type JudgedRequest = {
  key: string;
  /** The key of the same input at length one, for a list's maximum cases. */
  lengthOneKey: string;
  name: DimensionCaseName;
  scales: { reason: string } | undefined;
  outcome:
    { type: "answered"; results: number } | { type: "refused"; status: number };
  pagesAtN: number;
  pagesAt2N: number;
  statementsAtN: readonly JudgedStatement[];
  statementsAt2N: readonly JudgedStatement[];
  budgetPages: number;
  slowestStatementMs: number;
  ownerDeadlineMs: number;
};

type RequestWorkViolationOptions = {
  requests: readonly JudgedRequest[];
  /** Cases known to grow with the corpus, each with its reason. */
  allowances: ReadonlySet<string>;
  /** Cases whose one statement grows only by index depth, by case key. */
  descentAllowances: ReadonlyMap<string, DescentAllowance>;
};

/**
 * Every way a request surface's read work fails the gate.
 *
 * A request issues the same statements at N and 2N, none of them reading
 * more than an index level's slack more pages, and stays within its
 * surface's budget, unless its case is listed with a reason. A listed case that has
 * become bounded is reported too, so the list only shrinks as reads are
 * fixed. A list at its maximum reads no more than at length one unless its
 * input declares why; a filter value the corpus holds must answer decisions,
 * or the case never reached the read it is there to measure.
 */
export const requestWorkViolations = ({
  requests,
  allowances,
  descentAllowances,
}: RequestWorkViolationOptions): string[] => {
  const pagesAtN = new Map(
    requests.map(({ key, pagesAtN: pages }) => [key, pages]),
  );
  const measured = new Set(requests.map(({ key }) => key));
  const violations = [...allowances, ...descentAllowances.keys()]
    .filter((key) => !measured.has(key))
    .map((key) => `${key}: allowed, but no measured request has this key`);
  for (const request of requests) {
    const { key } = request;
    const growth = corpusGrowth(request, descentAllowances.get(key));
    const grows = growth.length > 0;
    const overBudget = request.pagesAt2N > request.budgetPages;
    if (allowances.has(key)) {
      if (!grows && !overBudget) {
        violations.push(
          `${key}: reads the same pages at N and at 2N within budget; remove its allowance`,
        );
      }
    } else {
      if (overBudget) {
        violations.push(
          `${key}: ${String(request.pagesAt2N)} pages at 2N, budget ${String(request.budgetPages)}`,
        );
      }
      for (const reason of growth) {
        violations.push(`${key}: ${reason}`);
      }
    }
    if (
      request.name === "hit" &&
      (request.outcome.type !== "answered" || request.outcome.results === 0)
    ) {
      violations.push(`${key}: a value the corpus holds answered no decision`);
    }
    if (MAXIMUM_LIST_CASES.has(request.name) && request.scales === undefined) {
      const atLengthOne = pagesAtN.get(request.lengthOneKey);
      if (atLengthOne === undefined) {
        violations.push(`${key}: no length-one case to compare with`);
      } else if (
        request.pagesAtN >
        atLengthOne +
          STATEMENT_GROWTH_SLACK_PAGES * request.statementsAtN.length
      ) {
        violations.push(
          `${key}: ${String(atLengthOne)} pages at length one, ${String(request.pagesAtN)} at the maximum`,
        );
      }
    }
    // The hang guard the statement gates share: a quarter of the deadline
    // the reading owner applies, so a slow statement fails here, not live.
    if (request.slowestStatementMs > request.ownerDeadlineMs / 4) {
      violations.push(
        `${key}: a statement ran ${String(Math.round(request.slowestStatementMs))} ms, over a quarter of its ${String(request.ownerDeadlineMs)} ms deadline`,
      );
    }
  }
  return violations;
};
