import * as v from "valibot";

import {
  chatEntityRef,
  chatRef,
  contentText,
  passthroughId,
  projectionBranch,
} from "@/api/lib/chat/projection-schema";
import type { GroundedReviewFix } from "@/api/lib/document-review/contract";
import {
  DOCUMENT_REVIEW_RUN_ERROR_CODES,
  DOCUMENT_REVIEW_RUN_STATUSES,
  PLAYBOOK_PIN_PROVENANCES,
} from "@/api/lib/document-review/run-contract";
import { POSITION_SEVERITIES } from "@/api/lib/workflow/playbook-positions";
import { VERDICT_TIERS } from "@/api/lib/workflow/verdict-tiers";

const reviewIdentity = {
  matterId: chatRef("matter"),
  documentId: chatEntityRef({ from: "sibling", key: "matterId" }),
  runId: passthroughId(),
};

export const START_DOCUMENT_REVIEW_PROJECTION = v.strictObject({
  ...reviewIdentity,
  playbookId: passthroughId(),
});

const paragraphChange = {
  blockId: passthroughId(),
  find: contentText(),
  replace: contentText(),
};

const fix = v.variant("kind", [
  projectionBranch(
    v.strictObject({
      kind: v.literal("replaceInBlock"),
      ...paragraphChange,
    }),
  ),
  projectionBranch(
    v.strictObject({
      kind: v.literal("replaceParagraphs"),
      replacements: v.array(v.strictObject(paragraphChange)),
    }),
  ),
  projectionBranch(
    v.strictObject({
      kind: v.literal("replaceBlock"),
      blockId: passthroughId(),
      text: contentText(),
    }),
  ),
  projectionBranch(
    v.strictObject({
      kind: v.literal("insertAfterBlock"),
      blockId: passthroughId(),
      text: contentText(),
    }),
  ),
]) satisfies v.GenericSchema<GroundedReviewFix>;

export const READ_DOCUMENT_REVIEW_PROJECTION = v.strictObject({
  ...reviewIdentity,
  status: v.picklist(DOCUMENT_REVIEW_RUN_STATUSES),
  playbookProvenance: v.picklist(PLAYBOOK_PIN_PROVENANCES),
  errorCode: v.nullable(v.picklist(DOCUMENT_REVIEW_RUN_ERROR_CODES)),
  completed: v.number(),
  total: v.number(),
  findings: v.array(
    v.strictObject({
      positionId: passthroughId(),
      positionTitle: contentText(),
      severity: v.picklist(POSITION_SEVERITIES),
      verdict: v.nullable(v.picklist(VERDICT_TIERS)),
      extracted: v.nullable(
        v.strictObject({ value: contentText(), text: contentText() }),
      ),
      rationale: v.nullable(contentText()),
      recommendation: v.nullable(contentText()),
      fix: v.nullable(fix),
    }),
  ),
});
