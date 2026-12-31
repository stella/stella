import { type ReactElement, type ReactNode, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SkillCitationCheckState } from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ChevronRightIcon, PencilLineIcon } from "@stll/ui/icons";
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
import { TabsPanel } from "@stll/ui/tabs";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { ExpandableText } from "@/features/knowledge/expandable-text";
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
  SKILL_EDITOR_WIDTH_CLASS,
  SKILL_OVERVIEW_CLASS,
  SKILL_OVERVIEW_ICON_CLASS,
  SKILL_OVERVIEW_TITLE_CLASS,
  SKILL_TITLE_SLOT,
  SKILL_TOOLS_CLASS,
} from "./skill-page-shape";

type OverviewView = "monitor" | "settings" | "tests";

type OverviewPanelProps = {
  boundClientId: string | null;
  boundWorkspaceId: string | null;
  /** Whether the reader may see the skill's record. */
  canViewRecord: boolean;
  contentHash: string;
  editingText: boolean;
  enabled: boolean;
  onOpen: (view: OverviewView) => void;
  onEditCitation: (path: string) => void;
  onToggleDetails: () => void;
  published: boolean;
  scope: "private" | "team";
  skillId: string;
};

type SkillOverviewProps = OverviewPanelProps & {
  tools: ReactNode;
  description: string;
  descriptionField: ReactElement | null;
  detailsOpen: boolean;
  icon: SkillIconName;
  name: string;
  /** Null where the reader may not change the skill. */
  onChangeIcon: ((icon: SkillIconName) => void) | null;
  onUse: () => void;
  /** Publishing is the page's main action while something waits for it. */
  waitsForPublishing: boolean;
};

const SkillDescription = ({
  description,
  descriptionField,
}: Pick<SkillOverviewProps, "description" | "descriptionField">) => {
  const t = useTranslations();
  const [writingDescription, setWritingDescription] = useState(false);
  return writingDescription && descriptionField !== null ? (
    descriptionField
  ) : (
    <div className="text-muted-foreground flex items-start gap-2">
      <ExpandableText key={description} text={description} lines={3} />
      {descriptionField !== null && (
        <Button
          aria-label={t("common.description")}
          variant="ghost"
          size="icon-sm"
          onClick={() => setWritingDescription(true)}
        >
          <PencilLineIcon />
        </Button>
      )}
    </div>
  );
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
  tools,
  description,
  descriptionField,
  detailsOpen,
  icon,
  name,
  onChangeIcon,
  onUse,
  waitsForPublishing,
  ...summary
}: SkillOverviewProps) => {
  const t = useTranslations();
  return (
    <>
      <section className={SKILL_OVERVIEW_CLASS} data-slot="skill-overview">
        <div className="flex flex-col gap-2">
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
              <bdi className="wrap-anywhere">{name}</bdi>
            </Heading>
          </div>
          <SkillDescription
            key={detailsOpen ? "text" : "summary"}
            description={description}
            descriptionField={descriptionField}
          />
        </div>
        <div className={SKILL_TOOLS_CLASS}>
          <Button
            size="sm"
            onClick={onUse}
            variant={waitsForPublishing ? "outline" : "default"}
          >
            {t("catalogue.useInChat")}
          </Button>
          {tools}
        </div>
      </section>
      <TabsPanel value="overview" className="min-h-0">
        <OverviewPanel {...summary} />
      </TabsPanel>
    </>
  );
};

const OverviewPanel = ({
  boundClientId,
  boundWorkspaceId,
  canViewRecord,
  contentHash,
  editingText,
  enabled,
  onOpen,
  onEditCitation,
  onToggleDetails,
  published,
  scope,
  skillId,
}: OverviewPanelProps) => {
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
    <div className={cn("mx-auto w-full pt-2", SKILL_EDITOR_WIDTH_CLASS)}>
      <List>
        {canViewRecord && (
          <TestRow skillId={skillId} onOpen={() => onOpen("tests")} />
        )}
        <CitationsRow
          contentHash={editingText ? null : contentHash}
          onReview={() => setReviewing(true)}
          published={published}
          onRead={onToggleDetails}
          skillId={skillId}
        />
        <OverviewRow
          onOpen={() => onOpen("settings")}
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
        />
        {canViewRecord && published ? (
          <UsageLine onOpen={() => onOpen("monitor")} skillId={skillId} />
        ) : null}
      </List>
    </div>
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
  onOpen?: () => void;
  children?: ReactNode;
  title: string;
  tone: "neutral" | "success" | "warning";
};

const OverviewRow = ({
  action,
  children,
  title,
  tone,
  onOpen,
}: OverviewRowProps) => (
  <ListItem
    layout="wrap"
    render={onOpen ? <Button variant="plain" onClick={onOpen} /> : undefined}
  >
    <ListItemStatus tone={tone} />
    <ListItemContent>
      <ListItemTitle variant="statement">{title}</ListItemTitle>
      {children}
    </ListItemContent>
    {onOpen && (
      <DirectionalIcon
        className="text-muted-foreground size-4"
        icon={ChevronRightIcon}
      />
    )}
    {action !== undefined && <ListItemActions>{action}</ListItemActions>}
  </ListItem>
);

/** The newest finished test says how good the skill is. */
const TestRow = ({
  skillId,
  onOpen,
}: {
  skillId: string;
  onOpen: () => void;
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
      onOpen={onOpen}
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
  onRead: () => void;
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
    return (
      <Button onClick={onRead} size="sm" variant="outline">
        {tOverview("citationsRead")}
      </Button>
    );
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
    <OverviewRow
      tone="neutral"
      onOpen={onOpen}
      title={
        totalUses === 0
          ? tOverview("usageNone", { days: USAGE_DAYS })
          : tOverview("usage", {
              days: USAGE_DAYS,
              people: uniqueUsers,
              times: totalUses,
            })
      }
    />
  );
};
