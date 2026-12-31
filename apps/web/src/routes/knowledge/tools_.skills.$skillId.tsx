import { createFileRoute, notFound } from "@tanstack/react-router";
import * as v from "valibot";

import { skillViewSchema } from "@/lib/knowledge/skill-view.logic";
import { classifyToolEntry } from "@/lib/knowledge/tool-entry";
import { pageTitle } from "@/lib/page-title";
import {
  optionalFlagSearchSchema,
  optionalSearchStringSchema,
  optionalUuidSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";
import { turnAwaySignedOutVisitor } from "@/routes/knowledge/-knowledge-member-route";
import { ToolSkillPage } from "@/routes/knowledge/-member/tool-skill.page";
import { ToolSkillPending } from "@/routes/knowledge/-member/tool-skill.pending";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

/** An organization's own skill, by its id. Without an account there is
 *  nothing here, and nothing is asked for. */
export const Route = createFileRoute("/knowledge/tools_/skills/$skillId")({
  validateSearch: routeSearchSchema({
    /** A reader looks at the unpublished changes. */
    draft: optionalFlagSearchSchema,
    /** The path of the file on screen; without it, the instructions. */
    file: optionalSearchStringSchema(),
    fullScreen: optionalFlagSearchSchema,
    proposalId: optionalUuidSearchSchema,
    view: v.optional(v.fallback(skillViewSchema, "overview")),
  }),
  staticData: {
    presentation: routePresentation(
      { type: "knowledge-detail", detail: "skill" },
      {
        type: "label",
        labelKey: "knowledge.sections.tools.title",
        to: "/knowledge/tools",
      },
    ),
  },
  beforeLoad: async ({ context: { queryClient }, params }) => {
    if (classifyToolEntry(params.skillId) !== "skill") {
      notFound({ throw: true });
      return;
    }
    await turnAwaySignedOutVisitor({
      queryClient,
      visitor: { kind: "not-found" },
    });
  },
  head: () => ({
    meta: [{ title: pageTitle("knowledge.sections.tools.title") }],
  }),
  notFoundComponent: ToolEntryNotFound,
  component: ToolSkillPage,
  pendingComponent: ToolSkillPending,
});
