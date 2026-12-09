import { panic } from "better-result";

import {
  MATTER_DEADLINE_SOURCE_TYPE,
  type MatterDeadline,
  type MatterDeadlineReference,
  type MatterDeadlineSource,
} from "@stll/api-contract/matter-deadlines";

import type { matterDeadlines } from "@/api/db/schema";

export type MatterDeadlineRow = typeof matterDeadlines.$inferSelect;

const reference = (id: string | null): MatterDeadlineReference =>
  id === null ? { type: "unavailable" } : { type: "available", id };

/** The row's provenance; the table's source check makes each branch whole. */
const toSource = (row: MatterDeadlineRow): MatterDeadlineSource => {
  switch (row.sourceType) {
    case MATTER_DEADLINE_SOURCE_TYPE.DOCUMENT_EXCERPT:
      if (
        row.sourceQuote === null ||
        row.sourceQuoteStart === null ||
        row.sourceQuoteEnd === null
      ) {
        return panic("A document-excerpt deadline lost its quote");
      }
      return {
        type: MATTER_DEADLINE_SOURCE_TYPE.DOCUMENT_EXCERPT,
        document: reference(row.sourceEntityId),
        version: reference(row.sourceEntityVersionId),
        quote: row.sourceQuote,
        span: { start: row.sourceQuoteStart, end: row.sourceQuoteEnd },
      };
    case MATTER_DEADLINE_SOURCE_TYPE.LAWYER_INSTRUCTION:
      if (row.sourceInstruction === null) {
        return panic("An instructed deadline lost its instruction");
      }
      return {
        type: MATTER_DEADLINE_SOURCE_TYPE.LAWYER_INSTRUCTION,
        instruction: row.sourceInstruction,
      };
    default:
      row.sourceType satisfies never;
      return panic("Unhandled matter deadline source");
  }
};

const toProvision = (row: MatterDeadlineRow): MatterDeadline["provision"] => {
  const {
    provisionStatuteId,
    provisionId,
    provisionAppliedVersion,
    provisionJurisdiction,
  } = row;
  if (
    provisionStatuteId === null ||
    provisionId === null ||
    provisionAppliedVersion === null ||
    provisionJurisdiction === null
  ) {
    return null;
  }
  return {
    statuteId: provisionStatuteId,
    provisionId,
    appliedVersion: provisionAppliedVersion,
    jurisdiction: provisionJurisdiction,
  };
};

export const serializeMatterDeadline = (
  row: MatterDeadlineRow,
): MatterDeadline => ({
  id: row.id,
  workspaceId: row.workspaceId,
  label: row.label,
  status: row.status,
  computation: {
    jurisdiction: row.jurisdiction,
    triggerDate: row.triggerDate,
    period: { amount: row.periodAmount, unit: row.periodUnit },
    nominalEndDate: row.nominalEndDate,
    computedDate: row.computedDate,
    shifts: row.shifts,
    ruleSource: row.ruleSource,
    holidayCoverage: row.holidayCoverage,
  },
  provision: toProvision(row),
  source: toSource(row),
  proposedByUserId: row.proposedByUserId,
  proposedAt: row.proposedAt.toISOString(),
  decidedByUserId: row.decidedByUserId,
  decidedAt: row.decidedAt?.toISOString() ?? null,
  taskId: row.taskEntityId,
});
