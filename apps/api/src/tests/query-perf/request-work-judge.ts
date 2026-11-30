import {
  type DimensionCaseName,
  MAXIMUM_LIST_CASES,
} from "./request-surface-definition";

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
  budgetPages: number;
  slowestStatementMs: number;
  ownerDeadlineMs: number;
};

type RequestWorkViolationOptions = {
  requests: readonly JudgedRequest[];
  /** Cases known to grow with the corpus, each with its reason. */
  allowances: ReadonlySet<string>;
};

/**
 * Every way a request surface's read work fails the gate.
 *
 * A request reads the same pages at N and 2N and stays within its surface's
 * budget, unless its case is listed with a reason. A listed case that has
 * become bounded is reported too, so the list only shrinks as reads are
 * fixed. A list at its maximum reads no more than at length one unless its
 * input declares why; a filter value the corpus holds must answer decisions,
 * or the case never reached the read it is there to measure.
 */
export const requestWorkViolations = ({
  requests,
  allowances,
}: RequestWorkViolationOptions): string[] => {
  const pagesAtN = new Map(
    requests.map(({ key, pagesAtN: pages }) => [key, pages]),
  );
  const measured = new Set(requests.map(({ key }) => key));
  const violations = [...allowances]
    .filter((key) => !measured.has(key))
    .map((key) => `${key}: allowed, but no measured request has this key`);
  for (const request of requests) {
    const { key } = request;
    const grows = request.pagesAt2N !== request.pagesAtN;
    const overBudget = request.pagesAt2N > request.budgetPages;
    if (allowances.has(key)) {
      if (!grows && !overBudget) {
        violations.push(
          `${key}: reads ${String(request.pagesAtN)} pages at N and at 2N within budget; remove its allowance`,
        );
      }
    } else {
      if (overBudget) {
        violations.push(
          `${key}: ${String(request.pagesAt2N)} pages at 2N, budget ${String(request.budgetPages)}`,
        );
      }
      if (grows) {
        violations.push(
          `${key}: ${String(request.pagesAtN)} pages at N, ${String(request.pagesAt2N)} at 2N`,
        );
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
      } else if (request.pagesAtN > atLengthOne) {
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
