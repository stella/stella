import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { Button } from "@stll/ui/button";
import {
  ReviewOutOfDateNotice,
  type ReviewOutOfDateReason,
} from "@stll/ui/review-out-of-date-notice";

import { skillEditAccess } from "@/components/inspector/skill-history/skill-history.logic";
import { useSkillWrites } from "@/components/inspector/skill-history/use-skill-writes";
import { SkillChangesReview } from "@/components/skill-changes/skill-changes-review";
import { TextDiff } from "@/components/skill-changes/text-diff";
import { SkillChangedDetails } from "@/components/skill-publishing/skill-change-row";
import {
  SKILL_FIELD_LABEL,
  skillFieldChanges,
} from "@/components/skill-publishing/skill-publish.logic";
import {
  hasOpenSkillTabs,
  hasUnsavedSkillText,
} from "@/components/skill-publishing/sync-skill-tabs";
import { useSkillPublishing } from "@/components/skill-publishing/use-skill-publishing";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { getExportFileName } from "@/lib/export-download";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import {
  knowledgeKeys,
  skillDetailOptions,
  skillReviewOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { downloadFile } from "@/lib/utils";

import { type ReviewOrigin, SkillReviewHeader } from "./skill-review-header";
import {
  changedSinceSeen,
  type NewChanges,
  reviewedSkillFiles,
  seenReview,
  type SkillReview,
  type SkillReviewChanges,
} from "./skill-review.logic";
import { useReviewColumns, useViewedFiles } from "./viewed-files";

type SkillDraftReviewProps = {
  changes: SkillReviewChanges;
  onPublished: () => Promise<void>;
  onPublishing: (publishing: boolean) => void;
  origin: ReviewOrigin;
  review: SkillReview;
};

/** Everything a skill's draft changes, and the decision to publish it. */
export const SkillDraftReview = ({
  changes,
  onPublished,
  onPublishing,
  origin,
  review,
}: SkillDraftReviewProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const role = queryView(useQuery(roleOptions));
  useQueryViewError(role, "SkillDraftReview:role");
  const organizationId = user.activeOrganizationId;
  const skillId = review.id;
  const [seen, setSeen] = useState(() => seenReview(changes));
  const newChanges = changedSinceSeen(seen, seenReview(changes));
  const files = reviewedSkillFiles(changes);
  const viewedFiles = useViewedFiles(skillId, files);
  const { columns, onColumns } = useReviewColumns();

  const reviewOptions = skillReviewOptions(organizationId, user.id, skillId);
  // The files open beside the page are the only editors of this skill here.
  const readOpenSkill = async () =>
    hasOpenSkillTabs(skillId)
      ? await queryClient.query({
          ...skillDetailOptions(organizationId, user.id, skillId),
          staleTime: 0,
        })
      : null;
  const { pending, run } = useSkillPublishing({
    hasUnsavedText: async () => {
      const stored = await readOpenSkill();
      return stored !== null && hasUnsavedSkillText(skillId, stored);
    },
    onReplaced: () => undefined,
    reload: async () => {
      await queryClient.invalidateQueries({ queryKey: reviewOptions.queryKey });
      return (await Result.tryPromise(readOpenSkill)).unwrapOr(null);
    },
    skillId,
    updatedAt: review.updatedAt,
    write: useSkillWrites(skillId, review.updatedAt),
  });
  const publish = async () => {
    onPublishing(true);
    const published = await run({
      type: "publish",
      conflict: changes.conflict ? "keep_draft" : "refuse",
    });
    if (published) {
      await onPublished();
    }
    onPublishing(false);
  };

  const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
  const canPublish =
    role.type === "items" &&
    skillEditAccess({
      memberRole: role.items,
      origin: review.origin,
      ownerUserId: review.userId,
      scope: review.scope,
      userId: user.id,
    }) === "content";
  return (
    <>
      <SkillReviewHeader name={review.name} origin={origin} skillId={skillId}>
        {canPublish && (
          <Button
            disabled={newChanges !== null}
            disabledReason={t("knowledge.agentSkills.review.changedMeanwhile")}
            loading={pending}
            onClick={() => detached(publish(), "skill-review.publish")}
            size="sm"
          >
            {t("knowledge.agentSkills.publishing.publish")}
          </Button>
        )}
      </SkillReviewHeader>
      {newChanges !== null && (
        <div className="border-b px-4 py-2">
          <NewChangesNotice
            newChanges={newChanges}
            onSeen={() => setSeen(seenReview(changes))}
          />
        </div>
      )}
      <SkillChangesReview
        columns={columns}
        files={files}
        onColumns={onColumns}
        onOpenSide={({ key, path }, side) => {
          const resourceId = changes.files.find(({ id }) => id === key)?.[side]
            ?.resourceId;
          if (resourceId !== undefined) {
            detached(
              openSkillFile({
                failure: t("knowledge.agentSkills.resourceDownloadFailed"),
                path,
                resourceId,
                skillId,
                state: side === "before" ? "published" : "draft",
              }),
              "skill-review.open-file",
            );
          }
        }}
        source={{
          load: async ({ key, version }, signal) => {
            if (key === SKILL_FILE_NAME && changes.instructions !== null) {
              return changes.instructions;
            }
            const texts = unwrapApiResponse(
              await skill.draft
                .files({ fileId: toSafeId<"agentSkillResource">(key) })
                .get({ fetch: { signal } }),
            );
            if (texts.version !== version) {
              // The list is older than the file: read what changed.
              await queryClient.invalidateQueries({
                queryKey: reviewOptions.queryKey,
              });
            }
            return texts;
          },
          comparisonKey: (file) =>
            knowledgeKeys.skills.reviewedFile(
              organizationId,
              user.id,
              skillId,
              file,
            ),
        }}
        viewedFiles={viewedFiles}
      >
        <div className="flex flex-col gap-3 px-4 py-4">
          {review.scope === "team" && (
            <p className="text-muted-foreground text-sm">
              {t("knowledge.agentSkills.publishing.teamGetsChanges")}
            </p>
          )}
          <SkillReviewWarnings
            changes={changes}
            onTakePublished={
              canPublish && changes.instructions !== null
                ? () =>
                    detached(
                      run({
                        type: "take-published-instructions",
                        body: changes.instructions?.before ?? "",
                      }),
                      "skill-review.take-published",
                    )
                : undefined
            }
            pending={pending}
          />
          <SkillReviewDetails changes={changes} />
        </div>
      </SkillChangesReview>
    </>
  );
};

type OpenSkillFileOptions = {
  failure: string;
  path: string;
  resourceId: string;
  skillId: string;
  state: "draft" | "published";
};

const openSkillFile = async ({
  failure,
  path,
  resourceId,
  skillId,
  state,
}: OpenSkillFileOptions) => {
  const query = new URLSearchParams({ resourceId, state });
  const result = await fetchAuthenticatedDownload({
    url: apiUrl(
      `/skills/${encodeURIComponent(skillId)}/resources/download?${query.toString()}`,
    ),
  });
  if (Result.isError(result)) {
    notifyUserError(result.error, failure);
    return;
  }
  downloadFile(
    result.value.blob,
    getExportFileName(result.value.contentDisposition) ??
      path.split("/").at(-1) ??
      path,
  );
};

type NewChangesNoticeProps = { newChanges: NewChanges; onSeen: () => void };

/** The draft moved on: nothing is published before these were looked at. */
const NewChangesNotice = ({ newChanges, onSeen }: NewChangesNoticeProps) => {
  const t = useTranslations();
  return (
    <div role="status">
      <ReviewOutOfDateNotice
        actionLabel={t("knowledge.agentSkills.review.reviewNew")}
        className="mb-0"
        onAction={onSeen}
        reasons={[
          {
            id: "changed",
            label: t("knowledge.agentSkills.review.changedMeanwhile"),
          },
          ...(newChanges.details
            ? [{ id: "details", label: t("common.details") }]
            : []),
          ...newChanges.paths.map((path) => ({
            id: `file:${path}`,
            label: <bdi>{path}</bdi>,
          })),
        ]}
      />
    </div>
  );
};

type SkillReviewWarningsProps = {
  changes: SkillReviewChanges;
  onTakePublished: (() => void) | undefined;
  pending: boolean;
};

const SkillReviewWarnings = ({
  changes: { billingFiles, conflict, editors, scheduledChange },
  onTakePublished,
  pending,
}: SkillReviewWarningsProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const { id: userId } = useAuthenticatedUser();
  const colleagues = editors.filter(({ id }) => id !== userId);
  const reasons: ReviewOutOfDateReason[] = [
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
    ...(scheduledChange
      ? [
          {
            id: "scheduled",
            label: t("knowledge.agentSkills.publishing.scheduledChange"),
          },
        ]
      : []),
    ...billingFiles.map((name) => ({
      id: `billing:${name}`,
      label: t("knowledge.agentSkills.publishing.billingFile", { name }),
    })),
  ];
  return (
    <>
      {conflict && (
        <ReviewOutOfDateNotice
          actionLabel={t("knowledge.agentSkills.publishing.keepPublished")}
          actionPending={pending}
          className="mb-0"
          onAction={onTakePublished}
          reasons={[
            {
              id: "conflict",
              label: t("knowledge.agentSkills.publishing.conflict"),
            },
          ]}
        />
      )}
      <ReviewOutOfDateNotice className="mb-0" reasons={reasons} />
    </>
  );
};

/** The skill's changed details with their old and new wording. */
const SkillReviewDetails = ({
  changes: {
    details: { after, before, fields },
  },
}: {
  changes: SkillReviewChanges;
}) => {
  const t = useTranslations();
  if (fields.length === 0) {
    return null;
  }
  const { compared, named } = skillFieldChanges({
    changes: { fields },
    draft: after,
    published: before,
  });
  return (
    <section className="flex flex-col gap-3 rounded-lg border p-4">
      <h2 className="text-sm font-medium">{t("common.details")}</h2>
      {compared.map(({ baseline, field, text }) => (
        <div className="flex flex-col gap-1" key={field}>
          <h3 className="text-muted-foreground text-xs">
            {t(SKILL_FIELD_LABEL[field])}
          </h3>
          <TextDiff baseline={baseline} text={text} />
        </div>
      ))}
      <SkillChangedDetails fields={named} />
    </section>
  );
};
