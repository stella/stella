import { createFileRoute } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import {
  optionalUuidSearchSchema,
  routeSearchSchema,
} from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";
import { turnAwaySignedOutVisitor } from "@/routes/knowledge/-knowledge-member-route";
import { NewSkillPage } from "@/routes/knowledge/-member/new-skill.page";
import { NewSkillPending } from "@/routes/knowledge/-member/new-skill.pending";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

/** A skill being built with stella: `thread` is the chat that builds it. */
export const Route = createFileRoute("/knowledge/tools_/skills/new")({
  validateSearch: routeSearchSchema({ thread: optionalUuidSearchSchema }),
  staticData: {
    presentation: routePresentation(
      {
        type: "label",
        labelKey: "knowledge.agentSkills.newSkill",
        to: "/knowledge/tools/skills/new",
      },
      {
        type: "label",
        labelKey: "knowledge.sections.tools.title",
        to: "/knowledge/tools",
      },
    ),
    // The page opens the chat that builds the skill when it mounts.
    inspector: "opens-page-tab",
  },
  beforeLoad: async ({ context: { queryClient } }) => {
    await turnAwaySignedOutVisitor({
      queryClient,
      visitor: { kind: "not-found" },
    });
  },
  head: () => ({
    meta: [{ title: pageTitle("knowledge.agentSkills.newSkill") }],
  }),
  notFoundComponent: ToolEntryNotFound,
  component: NewSkillPage,
  pendingComponent: NewSkillPending,
});
