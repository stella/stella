import type { HttpStatusResponse } from "@/api/http/status";

/** A page's end fields, typed as the handler answers them. */
type PageEnd<TAnswer> = TAnswer extends {
  nextCursor: infer Cursor;
  paginationOutcome: infer Outcome;
  pageReach: infer Reach;
}
  ? { nextCursor: Cursor; paginationOutcome: Outcome; pageReach: Reach }
  : never;

/**
 * A fixture for what `TAnswer` answers. A page keeps the handler's own end
 * fields, so a fixture that leaves out its reach or its outcome does not
 * compile, and leaves the rest to the fixture. Besides the handler's own
 * other answers, a fixture may answer any HTTP status: the tools are tested
 * against failures the handler's type does not declare.
 */
type SearchHandlerFixtureAnswer<TAnswer> =
  | Exclude<TAnswer, { pageReach: unknown }>
  | HttpStatusResponse
  | (PageEnd<TAnswer> & Record<string, unknown>);

/**
 * A mock of a search handler that takes its arguments and answers a
 * fixture: `mock<SearchHandlerFixture<typeof searchDecisionsHandler>>()`.
 */
export type SearchHandlerFixture<
  THandler extends (...args: never[]) => Promise<unknown>,
> = (
  ...args: Parameters<THandler>
) => Promise<SearchHandlerFixtureAnswer<Awaited<ReturnType<THandler>>>>;
