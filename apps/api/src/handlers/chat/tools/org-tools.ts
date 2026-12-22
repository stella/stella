import { toolDefinition } from "@tanstack/ai";

import {
  askUserInputSchema,
  askUserOutputSchema,
} from "@stll/api-contract/chat-ask-user";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { SafeId } from "@/api/lib/branded-types";

// -----------------------------------------------------------------
// Org-level tools (always available)
// -----------------------------------------------------------------

type OrgToolsContext = {
  accessibleWorkspaceIds: SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
};

export const createOrgTools = (_context: OrgToolsContext) => ({
  [ASK_USER_TOOL_NAME]: toolDefinition({
    name: ASK_USER_TOOL_NAME,
    description:
      "Ask the user clarifying questions before executing " +
      "a complex task. Use this when the request is " +
      "ambiguous or requires decisions you cannot make " +
      "alone (jurisdiction, parties, preferences, scope). " +
      "The UI renders the questions automatically — clickable " +
      "chips when `options` is populated, a free-text input " +
      "otherwise (the user can switch from chips to free text " +
      "themselves via a 'Write your own' affordance). " +
      "WHEN THE ANSWER IS ONE OF A SMALL SET OF CHOICES, " +
      "ALWAYS populate `options` instead of inlining the " +
      "choices into the question text. Examples: yes/no, " +
      "EN/CS/DE, contract kinds, jurisdictions, named " +
      "parties already in scope. Do NOT phrase the question " +
      "as 'A, B, or something else?' and leave `options` " +
      "empty — that forces the user to type. Reserve free-form " +
      "(no `options`) for genuinely open-ended answers like " +
      "names, dates, free text. Once the user answers, " +
      "synthesize their input into a plan and execute it. " +
      "When the result has a `reply`, the user answered the questions " +
      "together in their own words, and `answers` holds only the options " +
      "they picked besides, each with its question's `index` from 0: work " +
      "out what the reply covers, and ask again only for what you still " +
      "cannot decide.",
    inputSchema: toTanStackToolSchema(askUserInputSchema, {
      nullUnionStrategy: "json-schema",
      omitValidationActions: ["check"],
    }),
    outputSchema: toTanStackToolSchema(askUserOutputSchema),
  }),
});
