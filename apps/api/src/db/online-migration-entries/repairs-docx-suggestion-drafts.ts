import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-docx-suggestion-drafts";

export default {
  id: "repairs-docx-suggestion-drafts",
  introducedBy: "20261224225452_docx_suggestion_drafts",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;
