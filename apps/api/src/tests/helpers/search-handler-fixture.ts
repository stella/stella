import type { HttpStatusResponse } from "@/api/http/status";

type PageEndField = "nextCursor" | "paginationOutcome" | "pageReach";

/**
 * A page as a fixture states it: the handler's own end fields, required,
 * and any of its other fields, typed as the handler answers them.
 */
type PageFixture<TAnswer> = TAnswer extends {
  nextCursor: infer Cursor;
  paginationOutcome: infer Outcome;
  pageReach: infer Reach;
}
  ? {
      nextCursor: Cursor;
      paginationOutcome: Outcome;
      pageReach: Reach;
    } & Partial<Omit<TAnswer, PageEndField>>
  : never;

/** The failures the tools are tested against beyond what a handler declares. */
type UndeclaredFailure = HttpStatusResponse<
  400 | 500 | 503,
  | { readonly code: string; readonly message: string }
  | { readonly message: string }
>;

/**
 * A fixture for what `TAnswer` answers: a page that states its whole end,
 * one of the handler's other answers (a refusal, an unavailable country),
 * or a failure the tools must survive though the handler declares none.
 */
type SearchHandlerFixtureAnswer<TAnswer> =
  | Exclude<TAnswer, { pageReach: unknown }>
  | UndeclaredFailure
  | PageFixture<TAnswer>;

/**
 * A mock of a search handler that takes its arguments and answers a
 * fixture: `mock<SearchHandlerFixture<typeof searchDecisionsHandler>>()`.
 */
export type SearchHandlerFixture<
  THandler extends (...args: never[]) => Promise<unknown>,
> = (
  ...args: Parameters<THandler>
) => Promise<SearchHandlerFixtureAnswer<Awaited<ReturnType<THandler>>>>;

/** The page a search handler answers, to type a fixture's rows by. */
export type SearchHandlerPage<
  THandler extends (...args: never[]) => Promise<unknown>,
> = Extract<Awaited<ReturnType<THandler>>, { pageReach: unknown }>;
