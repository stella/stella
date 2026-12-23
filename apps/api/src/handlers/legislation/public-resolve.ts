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
      accountAccess: ACCOUNT_ACCESS.sandbox,
      // The batch form of `by-eli`: `read_statute` already answers one read
      // per Work, so this stays out of the capability catalog.
      mcp: { type: "internal", reason: "public_indexing" },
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
