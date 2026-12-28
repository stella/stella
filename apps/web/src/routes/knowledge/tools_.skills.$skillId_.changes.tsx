import { createFileRoute, notFound } from "@tanstack/react-router";
import * as v from "valibot";

import { classifyToolEntry } from "@/lib/knowledge/tool-entry";
import { pageTitle } from "@/lib/page-title";
import { routeSearchSchema } from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";
import { turnAwaySignedOutVisitor } from "@/routes/knowledge/-knowledge-member-route";
import { SkillChangesPage } from "@/routes/knowledge/-member/skill-changes.page";
import { SkillChangesPending } from "@/routes/knowledge/-member/skill-changes.pending";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

/** The unpublished changes of an organization's skill, to review and publish. */
export const Route = createFileRoute(
  "/knowledge/tools_/skills/$skillId_/changes",
)({
  validateSearch: routeSearchSchema({
    /** Where publishing leads back to; the skill itself otherwise. */
    from: v.fallback(v.optional(v.picklist(["billing"])), undefined),
  }),
  staticData: {
    presentation: routePresentation(
      {
        type: "label",
        labelKey: "knowledge.agentSkills.review.title",
        to: "/knowledge/tools/skills/$skillId/changes",
      },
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
    meta: [{ title: pageTitle("knowledge.agentSkills.review.title") }],
  }),
  notFoundComponent: ToolEntryNotFound,
  component: SkillChangesPage,
  pendingComponent: SkillChangesPending,
});
