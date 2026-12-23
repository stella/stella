import { Result } from "better-result";

import {
  listCitingDecisionsBodySchema,
  listCitingDecisionsHandler,
} from "@/api/handlers/case-law/provisions/citing-decisions";
import { citingDecisionsSuccessResponseSchema } from "@/api/handlers/case-law/provisions/response-schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readCourtRegistry } from "@/api/lib/case-law/court-presentation";
import { loadPublicCourtWeights } from "@/api/lib/case-law/public-case-law-config";
import { withPublicCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import { projectResponseText } from "@/api/lib/search/project-response-text";

/** The decisions citing a provision; its reads are injectable for tests. */
export const createListCitingDecisions = ({
  caseLawDb = caseLawPublicReadDb,
  loadCourtWeights = loadPublicCourtWeights,
} = {}) =>
  createSafeBoundedPublicHandler(
    {
      effect: "read",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "public_indexing" },
      cache: { kind: "none" },
      response: withPublicCountryUnavailable(
        safePublicHandlerResponseSchemasWithStatusText(
          citingDecisionsSuccessResponseSchema,
        ),
      ),
      aggregateMutation: {
        type: "independent",
        reason:
          "Reads the public corpus's decisions citing one provision; writes nothing.",
      },
      body: listCitingDecisionsBodySchema,
    },
    async function* ({ body }) {
      const response = yield* Result.await(
        Result.tryPromise(
          async () =>
            await listCitingDecisionsHandler(body, {
              caseLawDb,
              courtRegistry: await readCourtRegistry(loadCourtWeights),
            }),
        ),
      );

      return Result.ok(
        projectResponseText(response, citingDecisionsSuccessResponseSchema),
      );
    },
  );

export default createListCitingDecisions();
