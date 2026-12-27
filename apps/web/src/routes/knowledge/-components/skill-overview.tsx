import { type ReactNode, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SkillCitationCheckState } from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { ChevronDownIcon } from "@stll/ui/icons";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import type { SkillIconName } from "@stll/ui/skill-icon";
import { SkillMark } from "@stll/ui/skill-mark";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillMonitorOptions } from "@/lib/knowledge/queries";
import { skillBlindTestsOptions } from "@/lib/knowledge/skill-blind-test-queries";
import {
  skillCitationCheckOptions,
  skillCitationReviewOptions,
} from "@/lib/knowledge/skill-build-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { SkillCitationReview } from "./skill-citation-review";
import { SkillIconPicker } from "./skill-icon-picker";
import {
  SKILL_OVERVIEW_CLASS,
  SKILL_OVERVIEW_ICON_CLASS,
  SKILL_OVERVIEW_TITLE_CLASS,
  SKILL_TITLE_SLOT,
} from "./skill-page-shape";

type OverviewView = "monitor" | "settings" | "tests";

type SkillOverviewProps = {
  boundClientId: string | null;
  boundWorkspaceId: string | null;
  /** Whether the reader may see the skill's record. */
  canViewRecord: boolean;
  contentHash: string;
  editingText: boolean;
  description: string;
  detailsOpen: boolean;
  enabled: boolean;
  icon: SkillIconName;
  name: string;
  /** Null where the reader may not change the skill. */
  onChangeIcon: ((icon: SkillIconName) => void) | null;
  onOpen: (view: OverviewView) => void;
  onEditCitation: (path: string) => void;
  onToggleDetails: () => void;
  onUse: () => void;
  published: boolean;
  scope: "private" | "team";
  skillId: string;
  /** Publishing is the page's main action while something waits for it. */
  waitsForPublishing: boolean;
};

const CITATIONS = {
  not_checked: { key: "citationsNone", tone: "warning" },
  partly_checked: { key: "citationsSome", tone: "warning" },
  checked: { key: "citationsAtBuild", tone: "success" },
} as const satisfies Record<
  SkillCitationCheckState,
  { key: string; tone: "success" | "warning" }
>;

/** What a skill is before anyone reads its text: what it does, whether it is
 *  good, and who has it. */
export const SkillOverview = ({
  boundClientId,
  boundWorkspaceId,
  canViewRecord,
  contentHash,
  editingText,
  description,
  detailsOpen,
  enabled,
  icon,
  name,
  onChangeIcon,
  onOpen,
  onEditCitation,
  onToggleDetails,
  onUse,
  published,
  scope,
  skillId,
  waitsForPublishing,
}: SkillOverviewProps) => {
  const t = useTranslations();
  const tOverview = useTranslations("knowledge.agentSkills.overview");
  const [reviewing, setReviewing] = useState(false);
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const current = queryView(
    useQuery({
      ...skillCitationReviewOptions(activeOrganizationId, id, skillId),
      enabled: reviewing,
    }),
  );
  useQueryViewError(current, "SkillOverview:active-citations");
  if (
    reviewing &&
    published &&
    !editingText &&
    current.type === "items" &&
    !current.refetchError &&
    current.items.review?.contentHash === contentHash
  ) {
    const review = current.items.review;
    return (
      <SkillCitationReview
        skillId={skillId}
        name={review.reviewer ?? t("common.unknownUser")}
        review={review}
        onEdit={onEditCitation}
        onClose={() => setReviewing(false)}
      />
    );
  }
  return (
    <section className={SKILL_OVERVIEW_CLASS} data-slot="skill-overview">
      <div className={SKILL_OVERVIEW_TITLE_CLASS}>
        <div className={SKILL_OVERVIEW_ICON_CLASS}>
          {onChangeIcon === null ? (
            <SkillMark icon={icon} size={32} />
          ) : (
            // The button's own padding must not push the icon off the edge.
            <div className="-ms-3">
              <SkillIconPicker
                icon={icon}
                onPick={onChangeIcon}
                skill={{ description, name }}
              />
            </div>
          )}
        </div>
        <Heading
          data-slot={SKILL_TITLE_SLOT}
          level={1}
          tabIndex={-1}
          variant="title"
        >
          <bdi>{description}</bdi>
        </Heading>
      </div>
      <List>
        {canViewRecord && (
          <TestRow onOpen={() => onOpen("tests")} skillId={skillId} />
        )}
        <CitationsRow
          contentHash={editingText ? null : contentHash}
          onReview={() => setReviewing(true)}
          published={published}
          onRead={detailsOpen ? null : onToggleDetails}
          skillId={skillId}
        />
        <OverviewRow
          action={
            <Button
              onClick={() => onOpen("settings")}
              size="sm"
              variant="outline"
            >
              {t("common.settings")}
            </Button>
          }
          title={
            published && !enabled
              ? t("knowledge.agentSkills.settingsPage.off")
              : tOverview(
                  audienceKey({
                    boundClientId,
                    boundWorkspaceId,
                    published,
                    scope,
                  }),
                )
          }
          tone={published && enabled ? "success" : "neutral"}
        >
          {canViewRecord && published ? (
            <UsageLine onOpen={() => onOpen("monitor")} skillId={skillId} />
          ) : null}
        </OverviewRow>
      </List>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          aria-expanded={detailsOpen}
          className="-ms-3"
          onClick={onToggleDetails}
          variant="muted"
        >
          {tOverview("text")}
          <ChevronDownIcon className={cn(detailsOpen && "rotate-180")} />
        </Button>
        <Button
          onClick={onUse}
          variant={waitsForPublishing ? "outline" : "default"}
        >
          {t("catalogue.useInChat")}
        </Button>
      </div>
    </section>
  );
};

const audienceKey = ({
  boundClientId,
  boundWorkspaceId,
  published,
  scope,
}: Pick<
  SkillOverviewProps,
  "boundClientId" | "boundWorkspaceId" | "published" | "scope"
>) => {
  if (!published) {
    return "audienceNone";
  }
  if (scope === "private") {
    return "audiencePrivate";
  }
  if (boundWorkspaceId !== null) {
    return "audienceMatter";
  }
  return boundClientId === null ? "audienceTeam" : "audienceClient";
};

type OverviewRowProps = {
  action?: ReactNode;
  children?: ReactNode;
  title: string;
  tone: "neutral" | "success" | "warning";
};

const OverviewRow = ({ action, children, title, tone }: OverviewRowProps) => (
  <ListItem layout="wrap">
    <ListItemStatus tone={tone} />
    <ListItemContent>
      <ListItemTitle variant="statement">{title}</ListItemTitle>
      {children}
    </ListItemContent>
    {action !== undefined && <ListItemActions>{action}</ListItemActions>}
  </ListItem>
);

/** The newest finished test says how good the skill is. */
const TestRow = ({
  onOpen,
  skillId,
}: {
  onOpen: () => void;
  skillId: string;
}) => {
  const tOverview = useTranslations("knowledge.agentSkills.overview");
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(skillBlindTestsOptions(activeOrganizationId, userId, skillId)),
  );
  useQueryViewError(view, "SkillOverview:tests");
  if (view.type !== "items") {
    return <QueryViewFeedback view={view} />;
  }
  const score =
    view.items.tests.find(({ status }) => status === "completed")?.score ??
    null;
  return (
    <OverviewRow
      action={
        <Button onClick={onOpen} size="sm" variant="outline">
          {tOverview(score === null ? "tryIt" : "seeTest")}
        </Button>
      }
      title={
        score === null
          ? tOverview("testNone")
          : tOverview("testScore", {
              found: score.withSkill,
              total: score.total,
            })
      }
      tone={score === null ? "neutral" : "success"}
    >
      <ListItemDescription variant="paragraph">
        {score === null || score.withoutSkill === null
          ? tOverview("testNoneBody")
          : tOverview("testWithout", {
              found: score.withoutSkill,
              total: score.total,
            })}
      </ListItemDescription>
    </OverviewRow>
  );
};

const CitationsRow = ({
  published,
  onReview,
  contentHash,
  onRead,
  skillId,
}: Pick<SkillOverviewProps, "published"> & {
  onReview: () => void;
  contentHash: string | null;
  /** Opens the text; null while it is open. */
  onRead: (() => void) | null;
  skillId: string;
}) => {
  const tOverview = useTranslations("knowledge.agentSkills.overview");
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(skillCitationCheckOptions(activeOrganizationId, userId, skillId)),
  );
  useQueryViewError(view, "SkillOverview:citations");
  const t = useTranslations();
  const reviewable =
    published &&
    contentHash !== null &&
    view.type === "items" &&
    view.items.state === "partly_checked" &&
    view.items.check !== null;
  const details = queryView(
    useQuery({
      ...skillCitationReviewOptions(activeOrganizationId, userId, skillId),
      enabled: reviewable,
    }),
  );
  useQueryViewError(details, "SkillOverview:citation-review");
  const format = useFormatter();
  const tCreate = useTranslations("knowledge.agentSkills.create");
  if (view.type !== "items" || view.refetchError !== undefined) {
    return (
      <QueryViewFeedback message={tCreate("citationsLoadFailed")} view={view} />
    );
  }
  if (view.items.state === null) {
    return null;
  }
  const { key, tone } = CITATIONS[view.items.state];
  const check = view.items.check ?? null;
  const changed =
    check !== null &&
    (contentHash === null || contentHash !== check.currentContentHash);
  const dated = (human: boolean) =>
    check === null ? null : (
      <ListItemDescription variant="paragraph">
        <time dateTime={check.checkedAt}>
          {human
            ? t("knowledge.agentSkills.citationReview.by", {
                name: "stella",
                date: format.dateTime(new Date(check.checkedAt), {
                  dateStyle: "long",
                }),
              })
            : tOverview("lastCheck", {
                date: format.dateTime(new Date(check.checkedAt), {
                  dateStyle: "long",
                }),
              })}
        </time>
      </ListItemDescription>
    );
  const review =
    reviewable &&
    details.type === "items" &&
    details.items.review?.contentHash === contentHash
      ? details.items.review
      : null;
  const name = review?.reviewer ?? t("common.unknownUser");
  const summary = review
    ? t("knowledge.agentSkills.citationReview.count", {
        stella: format.number(review.stella),
        person: format.number(review.checked),
        name,
        open: format.number(review.open),
      })
    : null;
  const attributed = review !== null && review.checked > 0;
  const action = () => {
    if (
      reviewable &&
      (details.type !== "items" || details.refetchError !== undefined)
    ) {
      return <QueryViewFeedback view={details} />;
    }
    if (review && summary && review.items.length > 0) {
      return (
        <Button size="sm" variant="outline" onClick={onReview}>
          {t("knowledge.agentSkills.citationReview.title")}
        </Button>
      );
    }
    return onRead !== null ? (
      <Button onClick={onRead} size="sm" variant="outline">
        {tOverview("citationsRead")}
      </Button>
    ) : undefined;
  };
  return (
    <OverviewRow
      action={action()}
      title={
        attributed && !changed
          ? t("knowledge.agentSkills.citationReview.scope")
          : tOverview(changed ? "citationsChanged" : key)
      }
      tone={
        changed || attributed || (tone === "success" && check === null)
          ? "neutral"
          : tone
      }
    >
      {dated(attributed)}
      {attributed && !changed && (
        <ListItemDescription variant="paragraph">{summary}</ListItemDescription>
      )}
      {key === "citationsSome" && !attributed && (
        <ListItemDescription variant="paragraph">
          {tOverview("citationsSomeBody")}
        </ListItemDescription>
      )}
    </OverviewRow>
  );
};

const USAGE_DAYS = 30;

const UsageLine = ({
  onOpen,
  skillId,
}: {
  onOpen: () => void;
  skillId: string;
}) => {
  const tOverview = useTranslations("knowledge.agentSkills.overview");
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(
      skillMonitorOptions(activeOrganizationId, userId, skillId, USAGE_DAYS),
    ),
  );
  useQueryViewError(view, "SkillOverview:usage");
  if (view.type !== "items") {
    return <QueryViewFeedback view={view} />;
  }
  const { totalUses, uniqueUsers } = view.items;
  return (
    <ListItemDescription variant="paragraph">
      {totalUses === 0 ? (
        tOverview("usageNone", { days: USAGE_DAYS })
      ) : (
        <Button onClick={onOpen} size="inline" variant="link">
          {tOverview("usage", {
            days: USAGE_DAYS,
            people: uniqueUsers,
            times: totalUses,
          })}
        </Button>
      )}
    </ListItemDescription>
  );
};
