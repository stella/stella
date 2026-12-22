import { Result } from "better-result";

import { resolveStatutesSuccessResponseSchema } from "@/api/handlers/legislation/catalog-response";
import {
  resolveStatutesBodySchema,
  resolveStatutesHandler,
} from "@/api/handlers/legislation/resolve";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";

/** The batch statute lookup; the database is injectable for tests. */
export const createResolveStatutes = (
  legislationDb = legislationPublicReadDb,
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "read",
      contract: "patch",
      response: safePublicHandlerResponseSchemasWithStatusText(
        resolveStatutesSuccessResponseSchema,
      ),
      // The batch form of `by-eli`: one read per Work is what `read_statute`
      // already answers, so an agent gains nothing from a second tool.
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "covered", by: "read_statute" },
      cache: { kind: "none" },
      body: resolveStatutesBodySchema,
    },
    async function* ({ body }) {
      const response = yield* Result.await(
        Result.tryPromise(
          async () => await resolveStatutesHandler(body, legislationDb),
        ),
      );

      return Result.ok(response);
    },
  );

export default createResolveStatutes();
