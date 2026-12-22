import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { List, ListItem, ListItemContent, ListItemTitle } from "@stll/ui/list";

import { useSkillWrites } from "@/components/inspector/skill-history/use-skill-writes";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { SkillDetail } from "@/components/skill-publishing/skill-publish.logic";
import { hasUnsavedSkillText } from "@/components/skill-publishing/sync-skill-tabs";
import { useSkillPublishing } from "@/components/skill-publishing/use-skill-publishing";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type BillingSkillPublishOfferProps = {
  /** Absent while a chosen file waits for the skill to be published. */
  onClose?: (() => void) | undefined;
  skillId: string;
};

/** Offers to publish a skill whose guideline file is not everybody's yet. */
export const BillingSkillPublishOffer = ({
  onClose,
  skillId,
}: BillingSkillPublishOfferProps) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const detail = useQuery(
    skillDetailOptions(activeOrganizationId, userId, skillId, "draft"),
  );
  const view = queryView(detail);
  useQueryViewError(view, "BillingSkillPublishOffer:query");
  return (
    <>
      <QueryViewFeedback view={view} />
      {view.type === "items" && (
        <PublishOffer
          detail={view.items}
          onClose={onClose}
          reload={async () => {
            const current = await detail.refetch();
            return current.isSuccess ? current.data : null;
          }}
        />
      )}
    </>
  );
};

type PublishOfferProps = {
  detail: SkillDetail;
  onClose: (() => void) | undefined;
  reload: () => Promise<SkillDetail | null>;
};

const PublishOffer = ({ detail, onClose, reload }: PublishOfferProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const write = useSkillWrites(detail.id, detail.updatedAt);
  const publishing = useSkillPublishing({
    hasUnsavedText: () => hasUnsavedSkillText(detail.id, detail),
    // No editor of the skill's instructions is open beside this offer.
    onReplaced: () => undefined,
    reload,
    skillId: detail.id,
    updatedAt: detail.updatedAt,
    write,
  });
  const isFirst = detail.publication === "unpublished";
  if (!isFirst && detail.draft === null) {
    return null;
  }
  return (
    <List>
      <ListItem>
        <ListItemContent>
          <ListItemTitle>{detail.name}</ListItemTitle>
          <p className="text-muted-foreground text-xs" role="status">
            {t(
              isFirst
                ? "knowledge.agentSkills.publishing.billingNeedsPublish"
                : "knowledge.agentSkills.publishing.unpublishedChanges",
            )}
          </p>
        </ListItemContent>
        {onClose !== undefined && (
          <Button onClick={onClose} type="button" variant="ghost">
            {t("common.close")}
          </Button>
        )}
        <Button
          loading={publishing.pending}
          onClick={() => {
            if (!isFirst) {
              detached(
                navigate({
                  params: { skillId: detail.id },
                  search: { from: "billing" },
                  to: "/knowledge/tools/skills/$skillId/changes",
                }),
                "billing-skill-publish-offer.review",
              );
              return;
            }
            detached(
              publishing.run({ type: "publish", conflict: "refuse" }),
              "billing-skill-publish-offer.first",
            );
          }}
          type="button"
        >
          {t("knowledge.agentSkills.publishing.publish")}
        </Button>
      </ListItem>
    </List>
  );
};
