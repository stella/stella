import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { List, ListItem, ListItemContent, ListItemTitle } from "@stll/ui/list";

import { useSkillWrites } from "@/components/inspector/skill-history/use-skill-writes";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SkillPublishDialog } from "@/components/skill-publishing/skill-publish-dialog";
import type { SkillDetail } from "@/components/skill-publishing/skill-publish.logic";
import { useSkillPublishing } from "@/components/skill-publishing/use-skill-publishing";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type BillingSkillPublishOfferProps = {
  onClose: () => void;
  skillId: string;
};

/** Offers to publish the skill whose guideline file was just saved. */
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
  onClose: () => void;
  reload: () => Promise<SkillDetail | null>;
};

const PublishOffer = ({ detail, onClose, reload }: PublishOfferProps) => {
  const t = useTranslations();
  const [reviewing, setReviewing] = useState(false);
  const write = useSkillWrites(detail.id, detail.updatedAt);
  const publishing = useSkillPublishing({
    detail,
    // No editor of the skill's instructions is open beside this offer.
    onReplaced: () => undefined,
    reload,
    write,
  });
  // A skill that was never published takes the saved file as it is.
  if (detail.publication !== "published" || detail.draft === null) {
    return null;
  }
  return (
    <>
      <List>
        <ListItem>
          <ListItemContent>
            <ListItemTitle>{detail.name}</ListItemTitle>
            <p className="text-muted-foreground text-xs" role="status">
              {t("knowledge.agentSkills.publishing.unpublishedChanges")}
            </p>
          </ListItemContent>
          <Button onClick={onClose} type="button" variant="ghost">
            {t("common.close")}
          </Button>
          <Button onClick={() => setReviewing(true)} type="button">
            {t("knowledge.agentSkills.publishing.publish")}
          </Button>
        </ListItem>
      </List>
      {reviewing && (
        <SkillPublishDialog
          changes={detail.draft}
          detail={detail}
          onClose={() => setReviewing(false)}
          publishing={publishing}
        />
      )}
    </>
  );
};
