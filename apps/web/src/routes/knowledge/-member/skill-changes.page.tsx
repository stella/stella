import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SkillDraftReview } from "@/features/knowledge/skill-changes/skill-draft-review";
import { SkillReviewHeader } from "@/features/knowledge/skill-changes/skill-review-header";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isMissingResourceError } from "@/lib/errors/route-resource";
import { skillReviewOptions } from "@/lib/knowledge/queries";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import {
  SkillChangesPending,
  SkillChangesShell,
} from "@/routes/knowledge/-member/skill-changes.pending";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

const changesRouteApi = getRouteApi(
  "/knowledge/tools_/skills/$skillId_/changes",
);

/** What publishing an organization's skill would change. */
export const SkillChangesPage = () => {
  const skillId = changesRouteApi.useParams({ select: (p) => p.skillId });
  return (
    <KnowledgeMemberOnly
      pending={<SkillChangesPending />}
      visitor={{ kind: "page", page: <ToolEntryNotFound /> }}
    >
      {() => (
        <SkillChangesShell>
          <MemberSkillChanges key={skillId} skillId={skillId} />
        </SkillChangesShell>
      )}
    </KnowledgeMemberOnly>
  );
};

const MemberSkillChanges = ({ skillId }: { skillId: string }) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const origin = changesRouteApi.useSearch({
    select: ({ from }) => from ?? "skill",
  });
  const navigate = changesRouteApi.useNavigate();
  const [publishing, setPublishing] = useState(false);
  const view = queryView(
    useQuery(skillReviewOptions(user.activeOrganizationId, user.id, skillId)),
  );
  useQueryViewError(view, "MemberSkillChanges:query");
  if (isMissingResourceError(queryViewError(view))) {
    return <ToolEntryNotFound />;
  }
  if (view.type === "pending") {
    return <SkillChangesPending />;
  }
  if (view.type !== "items") {
    return (
      <div className="p-4">
        <QueryViewFeedback view={view} />
      </div>
    );
  }
  const review = view.items;
  if (review.changes === null) {
    return (
      <>
        <SkillReviewHeader
          name={review.name}
          origin={origin}
          skillId={skillId}
        />
        {/* Just published here: the page is about to be left. */}
        {!publishing && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
            <p className="text-sm">
              {t("knowledge.agentSkills.review.nothing")}
            </p>
            <Button
              render={
                <Link
                  params={{ skillId }}
                  to="/knowledge/tools/skills/$skillId"
                />
              }
              variant="outline"
            >
              {t("inbox.lawChange.openSkill")}
            </Button>
          </div>
        )}
      </>
    );
  }
  // The review waits for this, as part of the publication it reports on.
  const leave = async () =>
    origin === "billing"
      ? await navigate({ to: "/settings/organization/billing" })
      : await navigate({
          params: { skillId },
          to: "/knowledge/tools/skills/$skillId",
        });
  return (
    <>
      <QueryViewFeedback view={view} />
      <SkillDraftReview
        changes={review.changes}
        onPublished={leave}
        onPublishing={setPublishing}
        origin={origin}
        review={review}
      />
    </>
  );
};
