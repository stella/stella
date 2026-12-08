import type { Query } from "@tanstack/react-query";
import { createIsomorphicFn } from "@tanstack/react-start";

import type { SsrRequestShape } from "@/lib/account/ssr-api-headers";
import { ssrRequestShape } from "@/lib/account/ssr-api-headers";
import { shouldDehydrateServerQuery } from "@/lib/react-query";
import { renderFamily } from "@/ssr-admission";
import {
  ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
  createServerDehydrationBudget,
} from "@/ssr-dehydration-budget";

type DehydrationOptions = {
  /** Where a capped render's line is written; the process's stderr. */
  writeDiagnostic?: (line: string) => void;
};

/**
 * The query state one server render may ship, for the request it answers.
 * An anonymous render ships at most `ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX` of
 * it: the most a crawler or a cold visitor can make one render serialize,
 * whatever a read returned. A render that hits the cap writes one
 * `ssr.dehydration_capped` line, with the path's family and nothing the
 * request carried. A member's render, whose reads are the member's own, is
 * left to the bounds of the reads themselves. A render whose request is
 * unknown is held to the anonymous cap.
 */
export const createRequestDehydrationPredicate = (
  request: SsrRequestShape | undefined,
  {
    writeDiagnostic = (line) => {
      process.stderr.write(line);
    },
  }: DehydrationOptions = {},
): ((query: Query) => boolean) => {
  if (request !== undefined && !request.anonymous) {
    return shouldDehydrateServerQuery;
  }
  return createServerDehydrationBudget({
    maxBytes: ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
    onCapped: () => {
      writeDiagnostic(
        `${JSON.stringify({
          severity: "INFO",
          message: "ssr.dehydration_capped",
          route:
            request === undefined ? "/other" : renderFamily(request.pathname),
          maxBytes: ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
        })}\n`,
      );
    },
  });
};

/** The predicate for the request being rendered; the app's own in a browser. */
export const requestDehydrationPredicate = createIsomorphicFn()
  .server(() => createRequestDehydrationPredicate(ssrRequestShape()))
  .client(() => shouldDehydrateServerQuery);
