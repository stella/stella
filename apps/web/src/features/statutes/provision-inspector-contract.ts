import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { positiveIntegerSchema } from "@stll/api-contract/domain-schemas";
import type { ProvisionViewPayload } from "@stll/decision-reader/reader-types";
import type { ProvisionWordingChoice } from "@stll/legal-ast/provision-wording";

/** Inspector view kind for one provision of a consolidated statute. */
export const PROVISION_VIEW = "statute-provision";

export type { ProvisionViewPayload } from "@stll/decision-reader/reader-types";

const nonEmpty = v.pipe(v.string(), v.nonEmpty());

const wordingChoiceSchema = v.variant("type", [
  v.strictObject({ type: v.literal("on_day"), day: apiDateSchema }),
  v.strictObject({
    type: v.literal("printed"),
    anchorId: v.pipe(v.string(), v.nonEmpty()),
  }),
]) satisfies v.GenericSchema<unknown, ProvisionWordingChoice>;

const provisionSchema = v.object({
  documentId: nonEmpty,
  eli: nonEmpty,
  jurisdiction: nonEmpty,
  anchorId: nonEmpty,
  wording: wordingChoiceSchema,
  highlightAnchorId: v.optional(nonEmpty),
  provisionLabel: v.string(),
  statuteTitle: v.string(),
  versionValidFrom: v.nullable(v.string()),
  versionCount: positiveIntegerSchema(),
  decisionContext: v.optional(
    v.object({
      court: nonEmpty,
      caseNumber: nonEmpty,
      appliedDocumentId: nonEmpty,
    }),
  ),
} satisfies Record<
  keyof ProvisionViewPayload,
  v.GenericSchema
>) satisfies v.GenericSchema<unknown, ProvisionViewPayload>;

export const isProvisionViewPayload = (
  value: unknown,
): value is ProvisionViewPayload => v.is(provisionSchema, value);

type ProvisionTabKey = Pick<
  ProvisionViewPayload,
  "documentId" | "anchorId" | "wording"
>;

/**
 * One tab per provision of a consolidation: opening the same provision again
 * focuses the tab that is already there. A wording picked off the page under
 * an anchor of its own is another text, so it has a tab of its own.
 */
export const provisionTabId = ({
  anchorId,
  documentId,
  wording,
}: ProvisionTabKey): string =>
  `${PROVISION_VIEW}:${documentId}:${wording.type === "printed" ? wording.anchorId : anchorId}`;

/** A short tab label: the provision, then the act it sits in. */
const provisionTabLabel = ({
  provisionLabel,
  statuteTitle,
}: Pick<ProvisionViewPayload, "provisionLabel" | "statuteTitle">): string =>
  statuteTitle === "" ? provisionLabel : `${provisionLabel} · ${statuteTitle}`;

export type ProvisionViewTab = {
  type: typeof PROVISION_VIEW;
  id: string;
  label: string;
  payload: ProvisionViewPayload;
};

/** The `openView` arguments for one provision; the id is the provision's. */
export const createProvisionViewTab = (
  payload: ProvisionViewPayload,
): ProvisionViewTab => ({
  type: PROVISION_VIEW,
  id: provisionTabId(payload),
  label: provisionTabLabel(payload),
  payload,
});
