import { useState } from "react";
import type { ReactNode } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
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
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import { ChevronDownIcon, UndoIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";

import {
  FULL_SCREEN_ROOT,
  FullScreenToggle,
  type SkillFullScreen,
} from "@/components/inspector/skill-history/full-screen-toggle";
import { ProposalMenu } from "@/components/inspector/skill-history/proposal-panel";
import { RevisionMenu } from "@/components/inspector/skill-history/revision-menu";
import {
  countOpenProposals,
  isProposableOrigin,
  type SkillEditAccess,
} from "@/components/inspector/skill-history/skill-history.logic";
import type { SkillBodyReview } from "@/components/inspector/skill-history/use-skill-body-review";
import { useSkillReviewActions } from "@/components/inspector/skill-history/use-skill-review-actions";
import { SkillChangeList } from "@/components/skill-publishing/skill-change-row";
import {
  type SkillChanges,
  type SkillDetail,
  skillStateLabel,
} from "@/components/skill-publishing/skill-publish.logic";
import { hasUnsavedSkillText } from "@/components/skill-publishing/sync-skill-tabs";
import {
  useSkillPublishing,
  type UseSkillPublishingOptions,
} from "@/components/skill-publishing/use-skill-publishing";
import { detached } from "@/lib/detached";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/relative-time";

type SkillHeaderControlsProps = Pick<
  UseSkillPublishingOptions,
  "onReplaced" | "reload" | "write"
> & {
  access: SkillEditAccess;
  /** The unpublished changes, whichever copy is shown. */
  changes: SkillChanges | null;
  /** A step the skill offers beside publishing, such as switching it on. */
  children?: ReactNode;
  detail: SkillDetail;
  fullScreen: SkillFullScreen | undefined;
  onShow: (state: SkillState) => void;
  review: SkillBodyReview;
  /** The page still saves something: publishing waits for it. */
  saving: boolean;
  shown: SkillState;
};

/**
 * The page's one row of controls: where the skill stands between its draft
 * and what everyone else uses, which opens its history, the step that
 * publishes it, and the rest in the "…" menu. On a wide screen it stands in
 * the row of the breadcrumb.
 */
export const SkillHeaderControls = ({
  access,
  changes,
  children,
  detail,
  fullScreen,
  onShow,
  review,
  saving,
  shown,
  ...options
}: SkillHeaderControlsProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const [discarding, setDiscarding] = useState(false);
  const { pending, run } = useSkillPublishing({
    ...options,
    hasUnsavedText: () => hasUnsavedSkillText(detail.id, detail),
    skillId: detail.id,
    updatedAt: detail.updatedAt,
  });
  const reviewActions = useSkillReviewActions(review);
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
  const openChanges = () =>
    detached(
      navigate({
        params: { skillId: detail.id },
        to: "/knowledge/tools/skills/$skillId/changes",
      }),
      "skill-publish.review",
    );
  const firstPublication = detail.publication === "unpublished";

  return (
    <EntityActions
      actions={
        draft === null || firstPublication
          ? reviewActions
          : [
              ...reviewActions,
              {
                disabled: saving || pending,
                icon: <UndoIcon />,
                label: t("knowledge.playbooks.discardChanges"),
                onClick: () => setDiscarding(true),
                separatorBefore: true,
                variant: "destructive",
              },
            ]
      }
      label={t("common.actions")}
    >
      <div
        className="flex min-w-0 items-center gap-1"
        data-slot="skill-header-controls"
        {...FULL_SCREEN_ROOT}
      >
        <SkillStateButton
          changes={shown === "published" ? null : changes}
          detail={detail}
          review={review}
        />
        {!editable && changes !== null && (
          <DraftSwitch onShow={onShow} shown={shown} />
        )}
        {countOpenProposals(review.proposals) > 0 && (
          <ProposalMenu
            authorName={review.authorName}
            onOpenProposal={review.openProposal}
            openProposalId={review.openProposalId}
            proposals={review.proposals}
          />
        )}
        {children}
        {editable && (firstPublication || draft !== null) && (
          <Button
            disabled={saving}
            disabledReason={t("common.saving")}
            loading={firstPublication && pending}
            onClick={firstPublication ? publishFirst : openChanges}
            size="sm"
          >
            {t("knowledge.agentSkills.publishing.publish")}
          </Button>
        )}
        <EntityActionsButton />
        {fullScreen !== undefined && (
          <FullScreenToggle fullScreen={fullScreen} />
        )}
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
};

type SkillStateButtonProps = {
  /** The unpublished changes of the copy on screen. */
  changes: SkillChanges | null;
  detail: SkillDetail;
  review: SkillBodyReview;
};

/** Where the copy on screen stands, which opens the history it stands in. */
const SkillStateButton = ({
  changes,
  detail: { origin, publication, updatedAt },
  review,
}: SkillStateButtonProps) => {
  const t = useTranslations();
  const state = skillStateLabel({ changes, publication, updatedAt });
  const label = t(state.label);
  // A skill that ships with the product is replaced, never published here.
  const isOwn = isProposableOrigin(origin);
  return (
    <RevisionMenu
      review={review}
      trigger={
        <Button
          size="sm"
          title={state.at === null ? undefined : formatFullTimestamp(state.at)}
          variant={review.compareRevisionId === null ? "ghost" : "outline"}
        >
          {isOwn ? (
            <span className="text-muted-foreground font-normal">
              <span className="hidden @4xl/top-bar:inline">
                {label}
                {state.at === null
                  ? null
                  : ` · ${formatRelativeTime(state.at)}`}
              </span>
              {/* The file's name needs the room before the time does. */}
              <span className="@4xl/top-bar:hidden">{t(state.short)}</span>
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

type SkillDraftNoticeProps = {
  onShow: (state: SkillState) => void;
  shown: SkillState;
};

/** Tells a reader that changes are being made, and lets them look. */
const DraftSwitch = ({ onShow, shown }: SkillDraftNoticeProps) => {
  const t = useTranslations();
  return shown === "published" ? (
    <Button onClick={() => onShow("draft")} size="sm" variant="ghost">
      {t("knowledge.agentSkills.publishing.draftInProgress")}
    </Button>
  ) : (
    <Button onClick={() => onShow("published")} size="sm" variant="outline">
      {t("knowledge.agentSkills.publishing.viewPublished")}
    </Button>
  );
};
