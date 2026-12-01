import { Result } from "better-result";
import * as v from "valibot";

import {
  PORTRAIT_MAX_BYTES,
  readJudgePortraitObject,
  readJudgePortraitPointer,
} from "@/api/handlers/case-law/judges/portrait";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const portraitResponseSchema = v.pipe(v.blob(), v.maxSize(PORTRAIT_MAX_BYTES));

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "public",
    reason: "Returns public judicial portraits.",
  },
  cache: { kind: "public", maxAge: 86_400 },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "public_indexing" },
  params: v.object({ judgeId: resourceIdSchema("caseLawJudge") }),
  response: safePublicHandlerResponseSchemasWithStatusText(
    portraitResponseSchema,
  ),
} satisfies PublicHandlerConfig;

/**
 * A judge's portrait, as the reader renders it beside the decision.
 *
 * Public corpus data on a public route, so the answer is cacheable and
 * carries the store's own validator. A judge with no portrait and a judge
 * that does not exist answer alike: the route says nothing about which.
 */
const readJudgePortrait = createSafeBoundedPublicHandler(
  config,
  async function* ({ params: { judgeId }, request, set }) {
    const pointer = yield* Result.await(
      Result.tryPromise(
        async () =>
          await caseLawPublicReadDb(
            async (tx) => await readJudgePortraitPointer(tx, judgeId),
          ),
      ),
    );
    if (pointer === null) {
      return Result.err(
        new HandlerError({ status: 404, message: "Portrait not found" }),
      );
    }

    // Outside the read transaction: object storage must never hold one open.
    const portrait = yield* Result.await(
      readJudgePortraitObject(pointer, request.signal),
    );
    if (portrait === null) {
      return Result.err(
        new HandlerError({ status: 404, message: "Portrait not found" }),
      );
    }

    set.headers["Content-Disposition"] = "inline";
    set.headers["Content-Type"] = pointer.contentType;
    set.headers["X-Content-Type-Options"] = "nosniff";
    if (portrait.etag !== null) {
      set.headers["ETag"] = portrait.etag;
    }

    return Result.ok(new Blob([portrait.bytes], { type: pointer.contentType }));
  },
);

export default readJudgePortrait;
