import { useState } from "react";
import type { ReactNode } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { List, ListItem, ListItemContent, ListItemTitle } from "@stll/ui/list";
import { ReviewDiffText } from "@stll/ui/review-diff-text";
import {
  ReviewOutOfDateNotice,
  type ReviewOutOfDateReason,
} from "@stll/ui/review-out-of-date-notice";
import { ScrollArea } from "@stll/ui/scroll-area";

import { ChangedToArrow } from "@/components/changed-to-arrow";
import { useSkillText } from "@/components/inspector/skill-history/use-skill-text";
import { fitsInlineComparison } from "@/components/skill-changes/compare-file-client";
import { compareLines } from "@/components/skill-changes/compare-file.logic";
import { SkillChangesReview } from "@/components/skill-changes/skill-changes-review";
import { isLargeFile } from "@/components/skill-changes/skill-changes.logic";
import { SkillFileChangeBadge } from "@/components/skill-publishing/skill-change-row";
import {
  SKILL_FIELD_LABEL,
  skillFieldChanges,
} from "@/components/skill-publishing/skill-publish.logic";
import { useSkillPublishing } from "@/components/skill-publishing/use-skill-publishing";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { getExportFileName } from "@/lib/export-download";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import { knowledgeKeys, skillReviewOptions } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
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
import { TextDiff } from "./text-diff";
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
  const organizationId = user.activeOrganizationId;
  const skillId = review.id;
  const [seen, setSeen] = useState(() => seenReview(changes));
  const newChanges = changedSinceSeen(seen, seenReview(changes));
  const files = reviewedSkillFiles(changes);
  const viewedFiles = useViewedFiles(skillId, files);
  const { columns, onColumns } = useReviewColumns();

  const reviewOptions = skillReviewOptions(organizationId, user.id, skillId);
  const text = useSkillText(skillId);
  const { pending, run } = useSkillPublishing({
    copyVersion: review.copyVersion,
    decidedOn: "reviewed-changes",
    skillId,
    text,
    typed: text.owner,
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
  const canPublish = review.editAccess === "content";
  const takePublished =
    canPublish && changes.instructions !== null
      ? () =>
          detached(
            run({
              type: "take-published-instructions",
              body: changes.instructions?.before ?? "",
            }),
            "skill-review.take-published",
          )
      : undefined;
  const [requestedByLine, setByLine] = useState(false);
  // Long rewrites go straight to the virtualized comparison, which already
  // handles background work and asks before opening very large files.
  const byLine =
    requestedByLine ||
    files.some(
      (file) =>
        file.key === SKILL_FILE_NAME &&
        file.content.type === "text" &&
        (!fitsInlineComparison(file.content.chars) || isLargeFile(file)),
    );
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
      {!byLine && (
        <PlainChanges
          changes={changes}
          onByLine={() => setByLine(true)}
          team={review.scope === "team"}
        >
          <SkillReviewWarnings
            changes={changes}
            onTakePublished={takePublished}
            pending={pending}
          />
          <SkillReviewDetails changes={changes} />
        </PlainChanges>
      )}
      {byLine && (
        <SkillChangesReview
          columns={columns}
          files={files}
          onColumns={onColumns}
          onOpenSide={({ key, path }, side) => {
            const resourceId = changes.files.find(({ id }) => id === key)?.[
              side
            ]?.resourceId;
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
            load: async ({ key }, signal) => {
              if (key === SKILL_FILE_NAME && changes.instructions !== null) {
                return changes.instructions;
              }
              return unwrapApiResponse(
                await skill.draft
                  .files({ fileId: toSafeId<"agentSkillResource">(key) })
                  .get({ fetch: { signal } }),
              );
            },
            onOutdated: async () =>
              await queryClient.invalidateQueries({
                queryKey: reviewOptions.queryKey,
              }),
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
              <Heading level={2} variant="title">
                {t("knowledge.agentSkills.publishing.teamGetsChanges")}
              </Heading>
            )}
            <SkillReviewWarnings
              changes={changes}
              onTakePublished={takePublished}
              pending={pending}
            />
            <SkillReviewDetails changes={changes} />
          </div>
        </SkillChangesReview>
      )}
    </>
  );
};

type PlainChangesProps = {
  changes: SkillReviewChanges;
  children: ReactNode;
  onByLine: () => void;
  team: boolean;
};

/** The sentences that change, without files or line numbers around them. */
const PlainChanges = ({
  changes,
  children,
  onByLine,
  team,
}: PlainChangesProps) => {
  const t = useTranslations();
  const { instructions } = changes;
  const lines =
    instructions === null
      ? []
      : compareLines(instructions.before, instructions.after).filter(
          ({ change }) => change !== "none",
        );
  const { files } = changes;
  return (
    <ScrollArea axis="vertical" className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-8 px-6 py-10">
        <Heading level={1} variant="title">
          {t(
            team
              ? "knowledge.agentSkills.publishing.teamGetsChanges"
              : "knowledge.agentSkills.review.title",
          )}
        </Heading>
        {children}
        {(lines.length > 0 || files.length > 0) && (
          <List>
            {lines.map(({ id, segments }) => (
              <ListItem key={id}>
                <p className="min-w-0 flex-1 text-sm wrap-anywhere" dir="auto">
                  <ReviewDiffText segments={segments} />
                </p>
              </ListItem>
            ))}
            {files.map((file) => (
              <ListItem key={file.id}>
                <ListItemContent>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <ListItemTitle>
                      <BidiText>{readableName(file.path)}</BidiText>
                    </ListItemTitle>
                    <SkillFileChangeBadge change={file.change} />
                  </div>
                  <p className="text-muted-foreground text-sm wrap-anywhere">
                    {file.publishedPath !== null && (
                      <>
                        <BidiText>{file.publishedPath}</BidiText>
                        <ChangedToArrow />
                      </>
                    )}
                    <BidiText>{file.path}</BidiText>
                  </p>
                </ListItemContent>
              </ListItem>
            ))}
          </List>
        )}
        <Button
          className="self-start"
          onClick={onByLine}
          size="sm"
          variant="outline"
        >
          {t("knowledge.agentSkills.overview.byLine")}
        </Button>
      </div>
    </ScrollArea>
  );
};

/** "references/our-positions.md" as a person would name it. */
const readableName = (path: string) => {
  const name = (path.split("/").at(-1) ?? path)
    .replace(/\.[^.]+$/u, "")
    .replaceAll(/[-_]+/gu, " ");
  return name.charAt(0).toLocaleUpperCase() + name.slice(1);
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
    "skill-resource",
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
  const compared = skillFieldChanges({
    draft: after,
    fields,
    invocationLabels: {
      auto: t("knowledge.agentSkills.invocationAuto"),
      manual: t("knowledge.agentSkills.invocationManual"),
    },
    published: before,
  });
  return (
    <section className="flex flex-col gap-3 rounded-lg border p-4">
      <Heading level={2} variant="label">
        {t("common.details")}
      </Heading>
      {compared.map(({ baseline, field, text }) => (
        <div className="flex flex-col gap-1" key={field}>
          <Heading level={3} tone="muted" variant="note">
            {t(SKILL_FIELD_LABEL[field])}
          </Heading>
          <TextDiff baseline={baseline} text={text} />
        </div>
      ))}
    </section>
  );
};
