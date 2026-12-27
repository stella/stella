import * as v from "valibot";

import { createClauseBodySchema } from "@stll/api-contract/clause-body";

import { LIMITS } from "@/api/lib/limits";

export const clauseBodySchema = createClauseBodySchema(LIMITS);

export const clauseExpectedBodySchema = v.pipe(
  v.array(
    v.looseObject({
      text: v.pipe(v.string(), v.maxLength(LIMITS.clauseExpectedBodyTextChars)),
    }),
  ),
  v.minLength(1),
  v.maxLength(LIMITS.clauseExpectedBodyParagraphs),
);
