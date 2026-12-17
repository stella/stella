import * as v from "valibot";

import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import { DECISION_JUDGE_ROLES } from "@stll/api-contract/case-law-judges";
import type { DecisionJudgeInput } from "@stll/case-law-ingestion-core/ingestion-types";
import { SHARED_TEXT_RULE_IDS } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

/** A judge as a decision record names one: the online observation's shape. */
const DECISION_JUDGE = v.union([
  v.strictObject({
    role: v.picklist(DECISION_JUDGE_ROLES),
    nameAsPrinted: v.string(),
  }),
  v.strictObject({
    role: v.picklist(DECISION_JUDGE_ROLES),
    czechDeclinedName: v.string(),
  }),
]) satisfies v.GenericSchema<unknown, DecisionJudgeInput>;

/**
 * The fields the contract carries loosely, read as the columns and owners
 * the loader hands them to take them.
 */
export const BULK_RECORD_WRITES = v.looseObject({
  identifierRows: v.array(
    v.strictObject({
      type: v.picklist(Object.values(DECISION_IDENTIFIER_TYPES)),
      value: v.string(),
      normalizedValue: v.string(),
    }),
  ),
  extractionWarnings: v.optional(extractionWarningsSchema),
  /** Absent when the observation states none, which leaves stored ones alone. */
  judges: v.optional(v.array(DECISION_JUDGE)),
  parseProof: v.looseObject({
    sharedTextRuleEvidence: v.optional(
      v.nullable(
        v.record(
          v.picklist(SHARED_TEXT_RULE_IDS),
          v.picklist(["present", "absent", "unknown"]),
        ),
      ),
    ),
  }),
});
export type BulkRecordWrites = v.InferOutput<typeof BULK_RECORD_WRITES>;
