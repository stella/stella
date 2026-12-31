import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { DAY_IN_MS, parsePlainDate, Temporal } from "@stll/time";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { FileIcon } from "@stll/ui/icons";
import { IdentityText } from "@stll/ui/identity-text";
import { getMatterColor } from "@stll/ui/matter-colors";
import {
  PreviewCard,
  PreviewCardPopup,
  PreviewCardTrigger,
} from "@stll/ui/preview-card";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CHIP_TOUCH_TARGET_CLASS } from "@/components/chip-scale";
import { DocumentIcon } from "@/components/document-icon";
import { withDragAnnouncementData } from "@/components/drag-and-drop-live-region.logic";
import { InlineEdit } from "@/components/inline-edit";
import { MatterRef } from "@/components/matter-ref";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import { MatterContextMenu } from "@/components/workspaces/matter-context-menu";
import { TeamAvatars } from "@/features/workspaces/team-avatars";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { draggable } from "@/lib/drag-and-drop/element-registration";
import { useOrganizationCalendar } from "@/lib/organization/organization-today";
import { useMatterNumberingEnabled } from "@/lib/organization/use-matter-numbering";
import { queryView } from "@/lib/query-view.logic";
import {
  formatFullTimestamp,
  formatRelativeTime,
  UTC_MEDIUM_DATE_FORMAT,
} from "@/lib/relative-time";
import { overviewOptions } from "@/lib/workspaces/queries";
import type { Workspace } from "@/lib/workspaces/types";
import { toMatterCardDragData } from "@/routes/_protected.workspaces/-components/matter-client-drop.logic";

import { deadlineUrgency, matterCardPreviewEnabled } from "./matter-card.logic";
import type { DeadlineUrgency } from "./matter-card.logic";
import {
  MATTER_CARD_CLASS,
  MATTER_CARD_META_ROW_CLASS,
  MATTER_CARD_TITLE_ROW_CLASS,
} from "./matter-card.pending";

type OverviewData = NonNullable<
  Awaited<
    ReturnType<
      Exclude<ReturnType<typeof overviewOptions>["queryFn"], undefined>
    >
  >
>;

// `client-group` lets the card be dropped on another client's group.
type MatterCardDrag = "none" | "client-group";

type MatterCardProps = {
  workspace: Workspace;
  focused: boolean;
  drag: MatterCardDrag;
  hideClientName?: boolean;
};

export const MatterCard = ({
  workspace,
  focused,
  drag,
  hideClientName,
}: MatterCardProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const showMatterNumber = useMatterNumberingEnabled();
  const cardRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const lastActivityAt = formatRelativeTime(workspace.lastActivityAt);
  const [previewEnabled, setPreviewEnabled] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const previewQuery = useQuery({
    ...overviewOptions({
      workspaceId: workspace.id,
      organizationId: user.activeOrganizationId,
    }),
    enabled: matterCardPreviewEnabled(workspace.status, previewEnabled),
  });
  const previewView = queryView(previewQuery);
  const preview = previewView.type === "items" ? previewView.items : undefined;

  const hasPreviewContent =
    !!preview &&
    (preview.documentCount > 0 ||
      preview.taskCount > 0 ||
      preview.recentEntities.length > 0);

  const recencyClass = getRecencyClass(workspace.lastActivityAt);
  const deadline = useNextDeadline(workspace.nextDeadline);
  const isOverdue = deadline?.urgency === "overdue";
  const matterTintStyle: React.CSSProperties & { "--matter-tint": string } = {
    "--matter-tint": `color-mix(in srgb, ${getMatterColor(workspace.id)} 8%, transparent)`,
  };

  const clientId = workspace.client?.id ?? null;
  useExternalSyncEffect(() => {
    const element = cardRef.current;
    if (!element || drag === "none") {
      return undefined;
    }
    return draggable({
      element,
      name: "matter-card",
      // An open inline rename keeps text selection drags inside its input.
      canDrag: () => element.querySelector("input") === null,
      getInitialData: () =>
        withDragAnnouncementData(
          toMatterCardDragData({
            id: workspace.id,
            name: workspace.name,
            client: clientId === null ? null : { id: clientId },
          }),
          workspace.name,
        ),
      onDragStart: () => {
        setIsDragging(true);
        setPreviewOpen(false);
      },
      onDrop: () => setIsDragging(false),
    });
  }, [clientId, drag, workspace.id, workspace.name]);

  return (
    <MatterContextMenu
      target={{
        id: workspace.id,
        name: workspace.name,
        color: workspace.color,
        client: workspace.client,
        isArchived: workspace.status === WORKSPACE_STATUS.archived,
      }}
    >
      {({ rename, menuOpen }) => (
        <PreviewCard
          open={previewOpen}
          onOpenChange={(open) => {
            setPreviewOpen(open);
            if (open) {
              setPreviewEnabled(true);
            }
          }}
        >
          <PreviewCardTrigger
            closeDelay={0}
            delay={400}
            render={
              <div
                className={cn(
                  MATTER_CARD_CLASS,
                  isOverdue
                    ? "bg-destructive/[0.04] hover:bg-destructive/[0.08]"
                    : "hover:bg-[var(--matter-tint)]",
                  // Keep the matter colour visible while the right-click
                  // menu is open so the relation is obvious.
                  !isOverdue && menuOpen && "bg-[var(--matter-tint)]",
                  focused && "ring-primary ring-2",
                  isDragging && "opacity-50",
                )}
                ref={cardRef}
                style={matterTintStyle}
              />
            }
          >
            {/* Line 1: name + reference */}
            <div className={MATTER_CARD_TITLE_ROW_CLASS}>
              <Heading
                className="min-w-0 flex-1 overflow-hidden whitespace-pre"
                level={2}
                variant="label"
                dir="auto"
              >
                {rename.status === "editing" ? (
                  <InlineEdit
                    inputAriaLabel={t("workspaces.create.matterName")}
                    maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                    onChange={rename.setDraft}
                    onCancel={rename.cancel}
                    onCommit={rename.commit}
                    value={rename.draft}
                  />
                ) : (
                  <MatterRef
                    className="after:absolute after:inset-0"
                    // The link covers the card; a draggable link would start a
                    // native link drag instead of the card drag.
                    draggable={drag === "none" ? undefined : false}
                    onClick={() => setPreviewOpen(false)}
                    matter={workspace}
                  />
                )}
              </Heading>
              {showMatterNumber &&
                rename.status !== "editing" &&
                workspace.reference && (
                  <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1.5 font-mono text-xs">
                    <span
                      aria-hidden
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: getMatterColor(workspace.id) }}
                    />
                    {workspace.reference}
                  </span>
                )}
            </div>

            {/* Line 1.5: client name (flat view only) */}
            {!hideClientName &&
              (workspace.client ? (
                <Link
                  // Only the name opens the client: the link hugs its text,
                  // so the rest of the line stays the card's, and a coarse
                  // pointer gets the shared touch reach around it. The line
                  // keeps the card's 4px gap above it under a coarse pointer,
                  // so the reach stays clear of the title's line and the
                  // last line.
                  className={cn(
                    "text-muted-foreground hover:text-foreground z-10 -mt-1 max-w-full min-w-0 self-start text-xs hover:underline pointer-coarse:mt-0",
                    CHIP_TOUCH_TARGET_CLASS,
                  )}
                  onClick={(e) => e.stopPropagation()}
                  params={{ contactId: workspace.client.id }}
                  to="/contacts/$contactId"
                >
                  <IdentityText>{workspace.client.displayName}</IdentityText>
                </Link>
              ) : (
                <TruncatedText className="text-muted-foreground -mt-1 text-xs italic">
                  {t("workspaces.parties.personalLabel")}
                </TruncatedText>
              ))}

            {/* Line 2: tasks/items + deadline (left) | avatars + last active (right) */}
            <div className={MATTER_CARD_META_ROW_CLASS}>
              <div className="text-muted-foreground flex min-w-0 items-center gap-1.5">
                <TruncatedText>
                  {(() => {
                    if (workspace.openTaskCount > 0) {
                      return t("workspaces.tasksCount", {
                        count: workspace.openTaskCount,
                      });
                    }
                    if (workspace.entityCount > 0) {
                      return t("workspaces.entitiesCount", {
                        count: workspace.entityCount,
                      });
                    }
                    return t("workspaces.noItems");
                  })()}
                </TruncatedText>
                {deadline && (
                  <>
                    <span>·</span>
                    <TruncatedText
                      className={cn(DEADLINE_CLASS_NAMES[deadline.urgency])}
                    >
                      {deadline.label}
                    </TruncatedText>
                  </>
                )}
              </div>
              {/* Raised so a mouse reaches the avatars' and the time's
                  tooltips; a touch screen shows no tooltips, so a tap here
                  falls through to the card and opens the matter. */}
              <div className="relative z-10 flex shrink-0 items-center gap-2 pointer-coarse:pointer-events-none">
                {workspace.members.length > 0 && (
                  <TeamAvatars
                    emptyFallback={null}
                    leadUserId={workspace.leadUserId}
                    maxVisible={3}
                    members={workspace.members}
                    size="size-5"
                    textSize="text-(length:--avatar-initials-xs)"
                  />
                )}
                <Tooltip
                  content={formatFullTimestamp(workspace.lastActivityAt)}
                  render={<span className={cn("shrink-0", recencyClass)} />}
                >
                  {lastActivityAt}
                </Tooltip>
              </div>
            </div>
          </PreviewCardTrigger>

          {previewEnabled &&
            !hasPreviewContent &&
            (previewView.type === "pending" ||
              previewView.type === "error" ||
              (previewView.type === "items" &&
                previewView.refetchError !== undefined)) && (
              <PreviewCardPopup sideOffset={8}>
                <QueryViewFeedback view={previewView} />
              </PreviewCardPopup>
            )}
          {hasPreviewContent && (
            <PreviewPopupContent
              preview={preview}
              feedback={<QueryViewFeedback view={previewView} />}
            />
          )}
        </PreviewCard>
      )}
    </MatterContextMenu>
  );
};

/** Color-code recency: today = foreground, anything older = muted. */
const getRecencyClass = (date: string): string => {
  const timestamp = Temporal.Instant.from(date);
  const age =
    Temporal.Now.instant().epochMilliseconds - timestamp.epochMilliseconds;
  return age < DAY_IN_MS
    ? "text-foreground text-xs"
    : "text-muted-foreground text-xs";
};

const DEADLINE_CLASS_NAMES = {
  overdue: "text-destructive font-medium",
  soon: "text-warning font-medium",
  thisWeek: "text-foreground",
  later: "text-muted-foreground",
} as const satisfies Record<DeadlineUrgency, string>;

type DescribeDeadlineOptions = {
  deadline: Temporal.PlainDate;
  timeZone: string;
  /** The organization's calendar day, in `timeZone`. */
  today: string;
};

const describeDeadline = ({
  deadline,
  timeZone,
  today,
}: DescribeDeadlineOptions) => ({
  label: formatRelativeTime(deadline.toZonedDateTime(timeZone).toInstant()),
  urgency: deadlineUrgency({ deadline, today }),
});

/** The matter's next deadline as the card words it; null when it has none. */
const useNextDeadline = (nextDeadline: string | null) => {
  const calendar = useOrganizationCalendar();
  const format = useFormatter();
  const deadline = nextDeadline === null ? null : parsePlainDate(nextDeadline);
  if (deadline === null) {
    return null;
  }
  if (calendar.type === "items") {
    return describeDeadline({ deadline, ...calendar.items });
  }
  // Before the organization's day is known the date stands for itself.
  return {
    label: format.dateTime(
      deadline.toZonedDateTime("UTC").epochMilliseconds,
      UTC_MEDIUM_DATE_FORMAT,
    ),
    urgency: "later",
  } as const;
};

type PreviewPopupContentProps = {
  preview: OverviewData;
  feedback: React.ReactNode;
};

const PreviewPopupContent = ({
  preview,
  feedback,
}: PreviewPopupContentProps) => {
  const t = useTranslations();

  return (
    <PreviewCardPopup className="p-3" sideOffset={8}>
      {feedback}
      <div className="min-w-0 flex-1">
        {(preview.documentCount > 0 || preview.taskCount > 0) && (
          <div className="mb-2 flex gap-1">
            <div className="bg-muted flex-1 rounded-sm px-2 py-1 text-center text-xs tabular-nums">
              {t("workspaces.documentsCount", { count: preview.documentCount })}
            </div>
            {preview.taskCount > 0 && (
              <div className="bg-muted flex-1 rounded-sm px-2 py-1 text-center text-xs tabular-nums">
                {t("workspaces.tasksCount", { count: preview.taskCount })}
              </div>
            )}
          </div>
        )}
        {preview.recentEntities.slice(0, 3).map((entity) => (
          <div
            className="flex items-center gap-2 py-1 text-xs"
            key={entity.entityId}
          >
            {entity.mimeType ? (
              <DocumentIcon
                className="size-3.5 shrink-0"
                mimeType={entity.mimeType}
              />
            ) : (
              <FileIcon className="text-muted-foreground size-3.5 shrink-0" />
            )}
            <IdentityText className="flex-1">{entity.name}</IdentityText>
            {entity.updatedAt && (
              <Tooltip
                content={formatFullTimestamp(entity.updatedAt)}
                render={<span className="text-muted-foreground shrink-0" />}
              >
                {formatRelativeTime(entity.updatedAt)}
              </Tooltip>
            )}
          </div>
        ))}
      </div>
    </PreviewCardPopup>
  );
};
