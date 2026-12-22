import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  ReviewOutOfDateNotice,
  type ReviewOutOfDateReason,
} from "@stll/ui/review-out-of-date-notice";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { toEditorMarkdown } from "@/components/skill-body-markdown";
import { SkillFileDiff, SkillTextDiff } from "@/components/skill-file-diff";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { SkillChangedDetails, SkillChangeRow } from "./skill-change-row";
import {
  SKILL_FIELD_LABEL,
  type SkillChanges,
  type SkillDetail,
  skillFieldChanges,
  skillFileComparison,
} from "./skill-publish.logic";
import type { SkillPublishing } from "./use-skill-publishing";

type SkillPublishDialogProps = {
  changes: SkillChanges;
  detail: SkillDetail;
  onClose: () => void;
  publishing: SkillPublishing;
};

/** What publishing a skill's changes makes of it, and the decision to do so. */
export const SkillPublishDialog = ({
  changes,
  detail,
  onClose,
  publishing,
}: SkillPublishDialogProps) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const published = useQuery(
    skillDetailOptions(activeOrganizationId, userId, detail.id, "published"),
  );
  const publishedView = queryView(published);
  useQueryViewError(publishedView, "SkillPublishDialog:query");
  const { pending, run } = publishing;
  const publish = async () => {
    if (
      await run({
        type: "publish",
        conflict: changes.conflict ? "keep_draft" : "refuse",
      })
    ) {
      onClose();
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !pending) {
          onClose();
        }
      }}
      open
    >
      <DialogPopup className="sm:max-w-3xl" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {t("knowledge.agentSkills.publishing.publishChanges")}
          </DialogTitle>
          {detail.scope === "team" && (
            <p className="text-muted-foreground text-sm">
              {t("knowledge.agentSkills.publishing.teamGetsChanges")}
            </p>
          )}
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <QueryViewFeedback view={publishedView} />
          <SkillPublishWarnings changes={changes} />
          {publishedView.type === "items" && (
            <SkillPublishReview
              changes={changes}
              detail={detail}
              published={publishedView.items}
            />
          )}
        </DialogPanel>
        <DialogFooter>
          {changes.conflict && published.data !== undefined && (
            <Button
              disabled={pending}
              disabledReason={t("common.saving")}
              onClick={() =>
                detached(
                  run({
                    type: "take-published-instructions",
                    body: published.data.body,
                  }),
                  "skill-publish.take-published",
                )
              }
              variant="outline"
            >
              {t("knowledge.agentSkills.publishing.keepPublished")}
            </Button>
          )}
          <Button
            disabled={published.data === undefined}
            disabledReason={t("common.loading")}
            loading={pending}
            onClick={() => detached(publish(), "skill-publish.publish")}
          >
            {t("knowledge.agentSkills.publishing.publish")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

const SkillPublishWarnings = ({ changes }: { changes: SkillChanges }) => {
  const t = useTranslations();
  const format = useFormatter();
  const { id: userId } = useAuthenticatedUser();
  const colleagues = changes.editors.filter(({ id }) => id !== userId);
  const reasons: ReviewOutOfDateReason[] = [
    ...(changes.conflict
      ? [
          {
            id: "conflict",
            label: t("knowledge.agentSkills.publishing.conflict"),
          },
        ]
      : []),
    ...(colleagues.length > 0
      ? [
          {
            id: "colleagues",
            label: t("knowledge.agentSkills.publishing.colleagueChanges", {
              names: format.list(colleagues.map(({ name }) => name)),
            }),
          },
        ]
      : []),
    ...(changes.scheduledChange
      ? [
          {
            id: "scheduled",
            label: t("knowledge.agentSkills.publishing.scheduledChange"),
          },
        ]
      : []),
    ...changes.files
      .filter(
        ({ change, usedByBilling }) => change === "deleted" && usedByBilling,
      )
      .map(({ path }) => ({
        id: `billing:${path}`,
        label: t("knowledge.agentSkills.publishing.billingFile", {
          name: path,
        }),
      })),
  ];
  return <ReviewOutOfDateNotice className="mb-0" reasons={reasons} />;
};

type SkillPublishReviewProps = {
  changes: SkillChanges;
  detail: SkillDetail;
  published: SkillDetail;
};

const SkillPublishReview = ({
  changes,
  detail,
  published,
}: SkillPublishReviewProps) => {
  const t = useTranslations();
  const details = skillFieldChanges({ changes, draft: detail, published });
  return (
    <>
      {details.compared.map(({ baseline, field, text }) => (
        <section className="flex flex-col gap-1" key={field}>
          <h3 className="text-sm font-medium">{t(SKILL_FIELD_LABEL[field])}</h3>
          <SkillTextDiff baseline={baseline} text={text} />
        </section>
      ))}
      <SkillChangedDetails fields={details.named} />
      {changes.instructionsChanged && (
        <SkillFileDiff
          baseline={toEditorMarkdown(published.body)}
          heading={
            <h3 className="text-sm font-medium">
              {t("flows.steps.instructions")}
            </h3>
          }
          label={SKILL_FILE_NAME}
          text={toEditorMarkdown(detail.body)}
        />
      )}
      {changes.files.length > 0 && (
        <ul className="flex flex-col gap-1">
          {changes.files.map((file) => (
            <SkillPublishFile
              comparison={skillFileComparison({
                draft: detail,
                file,
                published,
              })}
              file={file}
              key={`${file.change}:${file.path}`}
            />
          ))}
        </ul>
      )}
    </>
  );
};

type SkillPublishFileProps = {
  comparison: ReturnType<typeof skillFileComparison>;
  file: SkillChanges["files"][number];
};

const SkillPublishFile = ({ comparison, file }: SkillPublishFileProps) => {
  const row = <SkillChangeRow file={file} />;
  if (comparison === null) {
    return <li>{row}</li>;
  }
  return (
    <li>
      <Collapsible>
        <CollapsibleTrigger
          render={<Button className="w-full" variant="plain" />}
        >
          {row}
        </CollapsibleTrigger>
        <CollapsiblePanel className="my-2" hiddenUntilFound={false}>
          <SkillFileDiff
            baseline={comparison.baseline}
            label={file.path}
            text={comparison.text}
          />
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
};
