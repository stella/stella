import { useState } from "react";
import type { ComponentProps } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { SkillEditAccess, SkillState } from "@stll/api-contract";
import { pushEach } from "@stll/collections";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { useObservedValue } from "@stll/ui/effects-dom";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import {
  ChevronDownIcon,
  EyeIcon,
  HistoryIcon,
  PencilIcon,
  PlayIcon,
  PowerIcon,
  UndoIcon,
} from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { useIsMobile } from "@stll/ui/use-mobile";

import {
  FULL_SCREEN_ROOT,
  FullScreenToggle,
} from "@/components/inspector/skill-history/full-screen-toggle";
import { ProposalMenu } from "@/components/inspector/skill-history/proposal-panel";
import { RevisionMenu } from "@/components/inspector/skill-history/revision-menu";
import {
  countOpenProposals,
  isProposableOrigin,
} from "@/components/inspector/skill-history/skill-history.logic";
import type { SkillBodyReview } from "@/components/inspector/skill-history/use-skill-body-review";
import { useSkillReviewActions } from "@/components/inspector/skill-history/use-skill-review-actions";
import { SkillChangeList } from "@/components/skill-publishing/skill-change-row";
import {
  type SkillChanges,
  type SkillDetail,
  skillStateLabel,
} from "@/components/skill-publishing/skill-publish.logic";
import {
  useSkillPublishing,
  type UseSkillPublishingOptions,
} from "@/components/skill-publishing/use-skill-publishing";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { detached } from "@/lib/detached";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/relative-time";

import {
  SKILL_HEADER_CONTROLS_CLASS,
  SkillPhoneHeader,
} from "./skill-page-shape";

/** How much of the header's row there is to stand in. */
type HeaderRoom = "wide" | "medium" | "narrow";

/** The row's widths, in pixels, below which something gives way. */
const WIDE_FROM = 1088;
const MEDIUM_FROM = 896;

const roomOf = (width: number): HeaderRoom => {
  if (width >= WIDE_FROM) {
    return "wide";
  }
  return width >= MEDIUM_FROM ? "medium" : "narrow";
};

/** Follows the whole row, which its own controls never resize. */
const observeRoom = (
  controls: HTMLElement,
  emit: (room: HeaderRoom) => void,
) => {
  const row = controls.closest("header");
  if (row === null) {
    return () => undefined;
  }
  const measure = () => {
    if (row.clientWidth > 0) {
      emit(roomOf(row.clientWidth));
    }
  };
  measure();
  const resized = new ResizeObserver(measure);
  resized.observe(row);
  return () => resized.disconnect();
};

type DraftSwitchOptions = {
  changes: SkillChanges | null;
  editable: boolean;
  shown: SkillState;
};

/** Tells a reader that changes are being made, and lets them look. */
const draftSwitchOf = ({ changes, editable, shown }: DraftSwitchOptions) => {
  if (editable || changes === null) {
    return null;
  }
  return shown === "published"
    ? ({
        label: "knowledge.agentSkills.publishing.draftInProgress",
        next: "draft",
        variant: "ghost",
      } as const)
    : ({
        label: "knowledge.agentSkills.publishing.viewPublished",
        next: "published",
        variant: "outline",
      } as const);
};

type SkillPageHeaderProps = Pick<
  UseSkillPublishingOptions,
  "text" | "typed"
> & {
  access: SkillEditAccess;
  /** The unpublished changes, whichever copy is shown. */
  changes: SkillChanges | null;
  detail: SkillDetail;
  /** While the page is one file: the way back out of it. */
  fullScreen: ComponentProps<typeof FullScreenToggle> | null;
  /** Null where the skill cannot be switched on, or is on already. */
  onEnable: (() => void) | null;
  onPreview: () => void;
  /** Null where the name cannot be changed. */
  onRename: (() => void) | null;
  onSelectView: (view: string) => void;
  onShow: (state: SkillState) => void;
  review: SkillBodyReview;
  /** The page still saves something: publishing waits for it. */
  saving: boolean;
  shown: SkillState;
  /** The view of the skill on screen, one of `views`. */
  view: string;
  views: readonly { label: string; value: string }[];
};

type SkillViewSelectProps = Pick<
  SkillPageHeaderProps,
  "onSelectView" | "view" | "views"
>;

const SkillViewSelect = ({
  onSelectView,
  view,
  views,
}: SkillViewSelectProps) => {
  const t = useTranslations();
  return (
    <Select
      onValueChange={(next) => {
        if (next !== null) {
          onSelectView(next);
        }
      }}
      value={view}
    >
      <SelectTrigger
        aria-label={t("organization.aiConfig.configure")}
        className="w-fit min-w-0"
        size="sm"
      >
        <SelectValue>
          {views.find(({ value }) => value === view)?.label}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {views.map(({ label, value }) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

type EnableSkillButtonProps = {
  onEnable: () => void;
  saving: boolean;
};

const EnableSkillButton = ({ onEnable, saving }: EnableSkillButtonProps) => {
  const t = useTranslations();
  return (
    <Button
      disabled={saving}
      disabledReason={t("common.saving")}
      onClick={onEnable}
      size="sm"
      variant="outline"
    >
      <PowerIcon className="size-3.5" />
      {t("knowledge.agentSkills.enableSkill")}
    </Button>
  );
};

type SkillHeaderActionsOptions = Pick<
  SkillPageHeaderProps,
  "onEnable" | "onRename" | "onShow" | "saving"
> & {
  draftSwitch: ReturnType<typeof draftSwitchOf>;
  isPhone: boolean;
  /** Null while the page is one file. */
  onPreview: (() => void) | null;
  room: HeaderRoom;
};

/** The skill's own actions, with those the row has no room for. */
const useSkillHeaderActions = ({
  draftSwitch,
  isPhone,
  onEnable,
  onPreview,
  onRename,
  onShow,
  room,
  saving,
}: SkillHeaderActionsOptions): EntityAction[] => {
  const t = useTranslations();
  const actions: EntityAction[] = [];
  if (onPreview !== null && room === "narrow") {
    actions.push({
      icon: <PlayIcon />,
      label: t("common.preview"),
      onClick: onPreview,
    });
  }
  // A reader's row has no room for the switch beside the views on a phone.
  if (draftSwitch !== null && room === "narrow") {
    actions.push({
      icon: <EyeIcon />,
      label: t(draftSwitch.label),
      onClick: () => onShow(draftSwitch.next),
    });
  }
  // Two steps and the views are more than a phone's row holds.
  if (onEnable !== null && isPhone) {
    actions.push({
      disabled: saving,
      icon: <PowerIcon />,
      label: t("knowledge.agentSkills.enableSkill"),
      onClick: onEnable,
    });
  }
  if (onRename !== null) {
    actions.push({
      icon: <PencilIcon />,
      label: t("common.rename"),
      onClick: onRename,
    });
  }
  return actions;
};

/**
 * Everything about the skill in one row, whichever view of it is on screen:
 * where it stands between its draft and what everyone else uses, which opens
 * its history, its views, a chat to try it in, the step that publishes it,
 * and the rest in the "…" menu. It stands in the breadcrumb's row, or on a
 * phone in a row of its own. While the page is one file, the views stand
 * aside for the way back.
 */
export const SkillPageHeader = ({
  access,
  changes,
  detail,
  fullScreen,
  onEnable,
  onPreview,
  onRename,
  onSelectView,
  onShow,
  review,
  saving,
  shown,
  view,
  text,
  typed,
  views,
}: SkillPageHeaderProps) => {
  const t = useTranslations();
  const isPhone = useIsMobile();
  const [row, setRow] = useState<HTMLElement | null>(null);
  const measured = useObservedValue(row, observeRoom, [], "wide");
  const room = isPhone ? "narrow" : measured;
  const showsViews = fullScreen === null;
  const navigate = useNavigate();
  const [discarding, setDiscarding] = useState(false);
  const { pending, run, settleTyped } = useSkillPublishing({
    copyVersion: detail.copyVersion,
    decidedOn: "current-text",
    skillId: detail.id,
    text,
    typed,
  });
  const reviewActions = useSkillReviewActions(review, {
    listsProposals: isPhone ? "always" : "none-open",
  });
  const editable = access === "content";
  const draft = editable ? detail.draft : null;
  const discard = async () => {
    if (await run({ type: "discard" })) {
      setDiscarding(false);
    }
  };
  const publishFirst = () =>
    detached(
      run({ type: "publish", conflict: "refuse" }),
      "skill-publish.first",
    );
  const openChanges = async () => {
    if (await settleTyped()) {
      await navigate({
        params: { skillId: detail.id },
        to: "/knowledge/tools/skills/$skillId/changes",
      });
    }
  };
  const firstPublication = detail.publication === "unpublished";
  const publishes = editable && (firstPublication || draft !== null);
  const draftSwitch = draftSwitchOf({ changes, editable, shown });
  const ownActions = useSkillHeaderActions({
    draftSwitch,
    isPhone,
    onEnable,
    onPreview: showsViews ? onPreview : null,
    onRename,
    onShow,
    room,
    saving,
  });
  // A list of its own: what a hook returned is not this render's to change.
  const actions: EntityAction[] = [];
  pushEach(actions, ownActions);
  pushEach(actions, reviewActions);
  if (draft !== null && !firstPublication) {
    actions.push({
      disabled: saving || pending,
      icon: <UndoIcon />,
      label: t("knowledge.playbooks.discardChanges"),
      onClick: () => setDiscarding(true),
      separatorBefore: true,
      variant: "destructive",
    });
  }

  const controls = (
    <EntityActions actions={actions} label={t("common.actions")}>
      <div
        className={SKILL_HEADER_CONTROLS_CLASS}
        ref={setRow}
        data-slot="skill-header-controls"
        {...FULL_SCREEN_ROOT}
      >
        <SkillStateButton
          changes={shown === "published" ? null : changes}
          detail={detail}
          iconOnly={isPhone && publishes}
          review={review}
          room={room}
        />
        {draftSwitch !== null && room !== "narrow" && (
          <Button
            onClick={() => onShow(draftSwitch.next)}
            size="sm"
            variant={draftSwitch.variant}
          >
            {t(draftSwitch.label)}
          </Button>
        )}
        {!isPhone && countOpenProposals(review.proposals) > 0 && (
          <ProposalMenu
            authorName={review.authorName}
            compact={room === "narrow"}
            onOpenProposal={review.openProposal}
            openProposalId={review.openProposalId}
            proposals={review.proposals}
          />
        )}
        {showsViews && (
          <SkillViewSelect
            onSelectView={onSelectView}
            view={view}
            views={views}
          />
        )}
        {showsViews && room !== "narrow" && (
          <Button onClick={onPreview} size="sm" variant="outline">
            <PlayIcon className="size-3.5" />
            {t("common.preview")}
          </Button>
        )}
        {onEnable !== null && !isPhone && (
          <EnableSkillButton onEnable={onEnable} saving={saving} />
        )}
        {publishes && (
          <Button
            disabled={saving}
            disabledReason={t("common.saving")}
            loading={firstPublication && pending}
            onClick={
              firstPublication
                ? publishFirst
                : () => detached(openChanges(), "skill-publish.review")
            }
            size="sm"
          >
            {t("knowledge.agentSkills.publishing.publish")}
          </Button>
        )}
        <EntityActionsButton size="sm" />
        {fullScreen !== null && <FullScreenToggle {...fullScreen} />}
      </div>
      <AlertDialog
        onOpenChange={(next) => {
          if (!next && !pending) {
            setDiscarding(false);
          }
        }}
        open={discarding}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("knowledge.agentSkills.publishing.discardTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("knowledge.agentSkills.publishing.discardDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogPanel>
            <ScrollArea className="max-h-80">
              <div className="flex flex-col gap-2">
                <p className="text-sm font-medium">
                  {t("knowledge.agentSkills.publishing.discardLoses")}
                </p>
                {draft !== null && <SkillChangeList changes={draft} />}
              </div>
            </ScrollArea>
          </AlertDialogPanel>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              {t("common.cancel")}
            </AlertDialogClose>
            <Button
              loading={pending}
              onClick={() => detached(discard(), "skill-publish.discard")}
              variant="destructive"
            >
              {t("knowledge.playbooks.discardChanges")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </EntityActions>
  );
  return isPhone ? (
    <SkillPhoneHeader>{controls}</SkillPhoneHeader>
  ) : (
    <ChromeHeaderActions>{controls}</ChromeHeaderActions>
  );
};

type SkillStateButtonProps = {
  /** The unpublished changes of the copy on screen. */
  changes: SkillChanges | null;
  detail: SkillDetail;
  /** The step that publishes stands in the row and needs the room. */
  iconOnly: boolean;
  review: SkillBodyReview;
  room: HeaderRoom;
};

/** Where the copy on screen stands, which opens the history it stands in. */
const SkillStateButton = ({
  changes,
  detail: { origin, publication, updatedAt },
  iconOnly,
  review,
  room,
}: SkillStateButtonProps) => {
  const t = useTranslations();
  const state = skillStateLabel({ changes, publication, updatedAt });
  // A skill that ships with the product is replaced, never published here.
  const isOwn = isProposableOrigin(origin);
  const at = state.at === null ? undefined : formatFullTimestamp(state.at);
  const variant = review.compareRevisionId === null ? "ghost" : "outline";
  if (iconOnly) {
    return (
      <RevisionMenu
        review={review}
        trigger={
          <Button
            aria-label={isOwn ? t(state.label) : t("common.history")}
            size="icon-sm"
            title={at}
            variant={variant}
          >
            <HistoryIcon className="size-3.5" />
          </Button>
        }
      />
    );
  }
  return (
    <RevisionMenu
      review={review}
      trigger={
        <Button size="sm" title={at} variant={variant}>
          {isOwn ? (
            <span className="text-muted-foreground font-normal">
              {/* The skill's name needs the room before the time does. */}
              {room === "wide"
                ? [
                    t(state.label),
                    ...(state.at === null
                      ? []
                      : [formatRelativeTime(state.at)]),
                  ].join(" · ")
                : t(state.short)}
            </span>
          ) : (
            t("common.history")
          )}
          <ChevronDownIcon />
        </Button>
      }
    />
  );
};
