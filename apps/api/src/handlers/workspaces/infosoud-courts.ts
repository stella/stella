import { Result } from "better-result";

import { compareByLocale } from "@stll/collation";
import {
  buildCourtMapFromEntries,
  InfoSoudAPIError,
  InfoSoudParseError,
  InfoSoudRequestError,
  isPragueDistrictCourtsGroup,
} from "@stll/infosoud";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { getInfoSoudClient } from "./infosoud-common";

const toInfoSoudCourtsError = (error: unknown): HandlerError => {
  if (error instanceof InfoSoudAPIError) {
    return new HandlerError({
      status: 502,
      code: error.status >= 500 ? "upstream_unavailable" : "internal_error",
      message: "InfoSoud returned an error while loading courts",
      cause: error,
    });
  }

  if (error instanceof InfoSoudParseError) {
    return new HandlerError({
      status: 502,
      code: "internal_error",
      message: "InfoSoud returned an invalid courts response",
      cause: error,
    });
  }

  if (error instanceof InfoSoudRequestError) {
    return new HandlerError({
      status: 502,
      code: "upstream_unavailable",
      message: "InfoSoud courts request failed",
      cause: error,
    });
  }

  return new HandlerError({
    status: 500,
    message: "InfoSoud courts lookup failed",
    cause: error,
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "native_tool_ui" },
  access: "read",
} satisfies WorkspaceHandlerConfig;

export const createInfosoudCourts = (
  getClient: typeof getInfoSoudClient = getInfoSoudClient,
) =>
  createSafeHandler(config, async function* () {
    const result = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const client = getClient();
          // Shared cacheable load; deliberately detached from caller signals
          // so in-flight dedup works: #getCachedOrLoad only shares an
          // in-flight load when no signal is passed, so threading each
          // request's own AbortSignal here would make every concurrent caller
          // on a cold courts cache start its own redundant throttled fetch. A
          // disconnected caller just abandons its await; the load keeps
          // running and populates the 24h cache for every other caller.
          //
          // Sequential, not Promise.all: the shared client serializes every
          // call through one politeness throttle, so both loads never run
          // concurrently anyway. Promise.all would still enqueue the district
          // load immediately, so a failure on the first load left the second
          // queued and running against InfoSoud after this handler had already
          // returned its error response.
          const courts = await client.getCourts();
          const districtCourts = await client.getDistrictCourts();
          const courtMap = buildCourtMapFromEntries([
            ...courts,
            ...districtCourts,
          ]);

          // Court names are always Czech (InfoSoud is the Czech court
          // registry), independent of the viewer's UI locale.
          const compareCourtNames = compareByLocale("cs-CZ");
          return Object.entries(courtMap)
            .filter(([code]) => !isPragueDistrictCourtsGroup(code))
            .map(([code, name]) => ({ code, name }))
            .toSorted((left, right) =>
              compareCourtNames(left.name, right.name),
            );
        },
        catch: toInfoSoudCourtsError,
      }),
    );

    return Result.ok({ courts: result });
  });

const infosoudCourts = createInfosoudCourts();

export default infosoudCourts;
