import { panic } from "better-result";

import type { QuestionAnswer } from "@/features/case-law/research/question-columns.logic";
import type { WorkspaceField } from "@/lib/types";

export type AiCellState =
  | { type: "not_run" }
  | { type: "queued" }
  | { type: "running" }
  | { type: "done" }
  | { type: "not_stated" }
  | { type: "not_found_in_cut_document" }
  | { type: "failed" }
  | { type: "refused"; reason: "modelRefusal" }
  | { type: "refused_budget" };

export const propertyAiCellState = (
  field: Pick<WorkspaceField, "aiSettlement" | "content"> | undefined,
): AiCellState => {
  if (field === undefined) {
    return { type: "not_run" };
  }
  const { aiSettlement, content } = field;
  if (aiSettlement !== null && aiSettlement !== undefined) {
    switch (aiSettlement.type) {
      case "value":
        return { type: "done" };
      case "notStated":
        return { type: "not_stated" };
      case "notFoundInCutDocument":
        return { type: "not_found_in_cut_document" };
      case "refused":
        return { type: "refused", reason: aiSettlement.reason };
      case "failed":
        return { type: "failed" };
      default:
        aiSettlement satisfies never;
        return panic("Unhandled AI cell settlement");
    }
  }
  switch (content.type) {
    case "pending":
      return { type: "running" };
    case "error":
      return { type: "failed" };
    case "unsupported":
    case "text":
    case "single-select":
    case "multi-select":
    case "file":
    case "date":
    case "int":
    case "money":
    case "person":
    case "clip":
    case "record":
      return { type: "done" };
    default:
      content satisfies never;
      return panic("Unhandled matter field state");
  }
};

export const aiCellRetryLabelKey = (
  field: Parameters<typeof propertyAiCellState>[0],
) => {
  if (field?.content.type === "unsupported" && !field.aiSettlement) {
    return "common.retry";
  }
  const { type } = propertyAiCellState(field);
  return type === "done" ||
    type === "not_stated" ||
    type === "not_found_in_cut_document"
    ? "common.regenerate"
    : "common.retry";
};

type QuestionAiCellStateOptions = {
  answer: QuestionAnswer | undefined;
  queued?: boolean;
  refusedBudget?: boolean;
};

export const questionAiCellState = ({
  answer,
  queued = false,
  refusedBudget = false,
}: QuestionAiCellStateOptions): AiCellState => {
  if (refusedBudget) {
    return { type: "refused_budget" };
  }
  if (queued) {
    return { type: "queued" };
  }
  if (answer === undefined) {
    return { type: "not_run" };
  }
  switch (answer.state) {
    case "pending":
      return { type: "running" };
    case "withdrawn":
    case "answered":
    case "not_stated":
      return { type: "done" };
    // Source licensing is a failure to answer, never a budget refusal.
    case "not_allowed":
    case "failed":
      return { type: "failed" };
    default:
      answer.state satisfies never;
      return panic("Unhandled research answer state");
  }
};
