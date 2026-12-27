import type { AnyRouteMatch, AnyRouter } from "@tanstack/react-router";
import { Result, TaggedError } from "better-result";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { withTimeout } from "@stll/concurrency/with-timeout";

import {
  splitPendingViews,
  withoutPendingView,
} from "@/routes/-route-pending-view";

/**
 * The longest a failed page waits for its loading views. They are files of
 * this server's own build, so a load that takes longer is stuck, not slow.
 */
export const FAILED_PAGE_VIEWS_WAIT_MS = 500;

export class FailedPageViewsError extends TaggedError("FailedPageViewsError")<{
  message: string;
  routeIds: string[];
  /** What ended the wait early; absent when the views failed to load. */
  cause: unknown;
}> {}

const hasFailed = ({ status, _notFound }: AnyRouteMatch): boolean =>
  status === "error" || status === "notFound" || _notFound === true;

type LoadFailedPageViewsOptions = {
  scheduleTimeout?: ScheduleTimeout | undefined;
};

/**
 * Loads the loading views a not-found or error page is rendered with. The
 * router loads a page's own before it renders, but not those of a failed match
 * and the matches below it, whose view a layout above may draw. React would
 * then stream the finished page first and fill in its loading view afterwards,
 * when the browser may have removed it already.
 *
 * A view that is not loaded in time is left out of this router, which belongs
 * to one request, and the default one is drawn: rendering it could hold the
 * page back or lose it.
 *
 * Remove this once React no longer sends a loading view it has replaced:
 * https://github.com/react/react/issues/35056
 */
export const loadFailedPageViews = async (
  router: AnyRouter,
  { scheduleTimeout }: LoadFailedPageViewsOptions = {},
) => {
  const matches: readonly AnyRouteMatch[] = router.state.matches;
  const failedAt = matches.findIndex(hasFailed);
  const views =
    failedAt === -1
      ? []
      : splitPendingViews(router.routesById, matches.slice(failedAt));
  if (views.length === 0) {
    return Result.ok();
  }
  const { cause, routeIds } = await missingAfterWait(views, scheduleTimeout);
  if (routeIds.length === 0) {
    return Result.ok();
  }
  for (const routeId of routeIds) {
    router.routesById = withoutPendingView(router.routesById, routeId);
  }
  return Result.err(
    new FailedPageViewsError({
      message: `The loading views of ${routeIds.join(", ")} did not load`,
      routeIds,
      cause,
    }),
  );
};

/**
 * The routes whose view did not load in time. A stuck load keeps whatever
 * waits for it, so this never sees the request's router.
 */
const missingAfterWait = async (
  views: ReturnType<typeof splitPendingViews>,
  scheduleTimeout: ScheduleTimeout | undefined,
): Promise<{ cause: unknown; routeIds: string[] }> => {
  const missing = new Set(views.map(({ routeId }) => routeId));
  const loadAll = async () => {
    await Promise.all(
      views.map(async ({ routeId, load }) => {
        const loading = load();
        await loading;
        // The router keeps a failure to itself: a server's loaded view answers
        // with the same promise again, a failed one starts over.
        if (load() === loading) {
          missing.delete(routeId);
        }
      }),
    );
  };
  const waited = await Result.tryPromise({
    try: async () => {
      await withTimeout(loadAll, {
        label: "Loading a failed page's loading views",
        timeoutMs: FAILED_PAGE_VIEWS_WAIT_MS,
        scheduleTimeout,
      });
    },
    catch: (error) => error,
  });
  return {
    cause: waited.isErr() ? waited.error : undefined,
    routeIds: [...missing],
  };
};
