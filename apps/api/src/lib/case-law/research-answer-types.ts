import type { JustificationContent } from "@/api/db/schema";
import type { CaseLawQuestionContent } from "@/api/db/schema-validators";

/**
 * What a question column asks for, and what a cell holds.
 *
 * A question column is a matter property asked of a decision: it carries the
 * same content the property does (kind, select options, fallback), its answer
 * is the same `FieldContent` a workspace field holds, and its provenance is the
 * same justification shape — so one cell renderer and one output registry serve
 * both surfaces.
 */
export type CaseLawResearchColumnContent = CaseLawQuestionContent;

type CaseLawResearchAnswerRunFacts = {
  model: string;
  completedAt: string;
  /** True when the decision was too long to send whole and passages were retrieved. */
  retrieved: boolean;
  rationale: string;
  /** The cited passages, in the citation shape a workspace justification uses. */
  justification: JustificationContent;
};

/**
 * Version 2 records the revision of the decision's text the answer was read
 * from (`decisionTextRevisionSql`); a version 1 run predates it.
 */
export type CaseLawResearchAnswerRun =
  | ({ version: 1 } & CaseLawResearchAnswerRunFacts)
  | ({ version: 2; revision: string } & CaseLawResearchAnswerRunFacts);
