import { useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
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
import { UndoIcon } from "@stll/ui/icons";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { ScrollArea } from "@stll/ui/scroll-area";

import type { SkillEditAccess } from "@/components/inspector/skill-history/skill-history.logic";
import { SkillChangeList } from "@/components/skill-publishing/skill-change-row";
import type {
  SkillChanges,
  SkillDetail,
} from "@/components/skill-publishing/skill-publish.logic";
import { hasUnsavedSkillText } from "@/components/skill-publishing/sync-skill-tabs";
import {
  useSkillPublishing,
  type UseSkillPublishingOptions,
} from "@/components/skill-publishing/use-skill-publishing";
import Tooltip from "@/components/tooltip";
import { detached } from "@/lib/detached";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/relative-time";

type SkillPublicationProps = {
  access: SkillEditAccess;
  /** The unpublished changes, whichever copy is shown. */
  changes: SkillChanges | null;
  detail: SkillDetail | undefined;
  onShow: (state: SkillState) => void;
  shown: SkillState;
} & Pick<
  SkillPublishControlsProps,
  "onReplaced" | "reload" | "saving" | "write"
>;

/** Where a skill stands between its draft and what everyone else uses. */
export const SkillPublication = ({
  access,
  changes,
  detail,
  onShow,
  shown,
  ...editing
}: SkillPublicationProps) => {
  if (detail === undefined) {
    return null;
  }
  if (access === "content") {
    return <SkillPublishControls detail={detail} {...editing} />;
  }
  return changes === null ? null : (
    <SkillDraftNotice onShow={onShow} shown={shown} />
  );
};

type SkillPublishControlsProps = Pick<
  UseSkillPublishingOptions,
  "onReplaced" | "reload" | "write"
> & {
  detail: SkillDetail;
  /** The page still saves something: publishing waits for it. */
  saving: boolean;
};

/**
 * What of a skill is not published yet, beside the one step that publishes
 * it. A skill with nothing to publish shows nothing.
 */
const SkillPublishControls = ({
  detail,
  saving,
  ...options
}: SkillPublishControlsProps) => {
  const publishing = useSkillPublishing({
    ...options,
    hasUnsavedText: () => hasUnsavedSkillText(detail.id, detail),
    skillId: detail.id,
    updatedAt: detail.updatedAt,
  });
  switch (detail.publication) {
    case "unpublished":
      return <FirstPublication publishing={publishing} saving={saving} />;
    case "published":
      return detail.draft === null ? null : (
        <UnpublishedChanges
          changes={detail.draft}
          publishing={publishing}
          saving={saving}
          skillId={detail.id}
        />
      );
    default:
      detail.publication satisfies never;
      return panic("Unhandled skill publication");
  }
};

type PublishStepProps = {
  publishing: ReturnType<typeof useSkillPublishing>;
  saving: boolean;
};

const FirstPublication = ({
  publishing: { pending, run },
  saving,
}: PublishStepProps) => {
  const t = useTranslations();
  return (
    <>
      <ReviewStatusBadge size="sm" tone="neutral">
        {t("knowledge.agentSkills.publishing.notPublished")}
      </ReviewStatusBadge>
      <Button
        disabled={saving}
        disabledReason={t("common.saving")}
        loading={pending}
        onClick={() =>
          detached(
            run({ type: "publish", conflict: "refuse" }),
            "skill-publish.first",
          )
        }
        size="sm"
      >
        {t("knowledge.agentSkills.publishing.publish")}
      </Button>
    </>
  );
};

type UnpublishedChangesProps = PublishStepProps & {
  changes: SkillChanges;
  skillId: string;
};

const UnpublishedChanges = ({
  changes,
  publishing,
  saving,
  skillId,
}: UnpublishedChangesProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const [discarding, setDiscarding] = useState(false);
  const label = t("knowledge.agentSkills.publishing.unpublishedChanges");
  const { pending, run } = publishing;
  const discard = async () => {
    if (await run({ type: "discard" })) {
      setDiscarding(false);
    }
  };
  return (
    <EntityActions
      actions={[
        {
          variant: "destructive",
          icon: <UndoIcon />,
          label: t("knowledge.playbooks.discardChanges"),
          onClick: () => setDiscarding(true),
        },
      ]}
      label={t("common.actions")}
    >
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground text-xs whitespace-nowrap">
          <Tooltip
            content={`${label} · ${formatFullTimestamp(changes.updatedAt)}`}
            render={<span />}
          >
            <span className="hidden @4xl:inline">
              {label}
              {" · "}
              {formatRelativeTime(changes.updatedAt)}
            </span>
            {/* The skill's name needs the room before this note does. */}
            <span className="@4xl:hidden">{t("knowledge.library.draft")}</span>
          </Tooltip>
        </span>
        <Button
          disabled={saving}
          disabledReason={t("common.saving")}
          onClick={() =>
            detached(
              navigate({
                params: { skillId },
                to: "/knowledge/tools/skills/$skillId/changes",
              }),
              "skill-publish.review",
            )
          }
          size="sm"
        >
          {t("knowledge.agentSkills.publishing.publish")}
        </Button>
        <EntityActionsButton
          disabledReason={saving || pending ? t("common.saving") : undefined}
        />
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
                <SkillChangeList changes={changes} />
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

type SkillDraftNoticeProps = {
  onShow: (state: SkillState) => void;
  shown: SkillState;
};

/** Tells a reader that changes are being made, and lets them look. */
const SkillDraftNotice = ({ onShow, shown }: SkillDraftNoticeProps) => {
  const t = useTranslations();
  return shown === "published" ? (
    <Button onClick={() => onShow("draft")} size="sm" variant="ghost">
      {t("knowledge.agentSkills.publishing.draftInProgress")}
    </Button>
  ) : (
    <>
      <ReviewStatusBadge size="sm" tone="neutral">
        {t("knowledge.agentSkills.publishing.unpublishedChanges")}
      </ReviewStatusBadge>
      <Button onClick={() => onShow("published")} size="sm" variant="outline">
        {t("knowledge.agentSkills.publishing.viewPublished")}
      </Button>
    </>
  );
};
