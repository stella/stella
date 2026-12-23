import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { isKnownBinaryResourcePath } from "@stll/skills/format";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import { TruncatedText } from "@stll/ui/truncated-text";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import {
  splitFrontmatter,
  toEditorMarkdown,
  toStoredMarkdown,
} from "@/components/skill-body-markdown";
import Tooltip from "@/components/tooltip";
import { useSkillLabel } from "@/lib/knowledge/built-in-skills";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { AVAILABLE_EVERYWHERE } from "@/lib/platform/requirements.logic";

import { skillResourceTabSkill } from "./inspector-active-skill";
import { BUILT_IN_SKILL_ORIGIN } from "./inspector-store-types";
import type { InstalledSkillResourceTab } from "./inspector-store-types";
import { InspectorTabHeader } from "./inspector-tab-header";
import type { SkillResourceTab } from "./inspector-tabs-store";
import { ProposalMenu } from "./skill-history/proposal-panel";
import { RevisionMenu } from "./skill-history/revision-menu";
import { SkillBodyWorkspace } from "./skill-history/skill-body-workspace";
import { countOpenProposals } from "./skill-history/skill-history.logic";
import {
  SkillSaveFailure,
  SkillTextConflict,
} from "./skill-history/skill-text-conflict";
import { useSkillBodyReview } from "./skill-history/use-skill-body-review";
import { useSkillReviewActions } from "./skill-history/use-skill-review-actions";
import {
  skillTabPath,
  useSkillFileText,
  useSkillText,
} from "./skill-history/use-skill-text";
import { useSkillView } from "./skill-history/use-skill-view";
import {
  detectSkillFileRenderMode,
  SkillResourceBody,
  SkillResourcePreview,
} from "./skill-resource-content";

const basenameOf = (path: string): string => {
  const lastSlash = path.lastIndexOf("/");
  return lastSlash === -1 ? path : path.slice(lastSlash + 1);
};

type SkillResourcePanelProps = {
  tab: SkillResourceTab;
  onClose: () => void;
};

export const SkillResourcePanel = ({
  tab,
  onClose,
}: SkillResourcePanelProps) =>
  tab.origin === BUILT_IN_SKILL_ORIGIN ? (
    <BuiltInSkillResourcePanel onClose={onClose} tab={tab} />
  ) : (
    <InstalledSkillResourcePanel
      key={JSON.stringify([
        tab.skillId,
        tab.id,
        tab.target,
        tab.editorGeneration,
      ])}
      onClose={onClose}
      tab={tab}
    />
  );

type SkillResourceTabMatterProps = {
  tab: SkillResourceTab;
};

/** The skill's title; the tooltip keeps its slug and the resource path. */
const SkillResourceTabMatter = ({ tab }: SkillResourceTabMatterProps) => {
  const skillLabel = useSkillLabel();
  return (
    <Tooltip
      content={`${tab.skillName} · ${tab.resourcePath}`}
      render={
        <span className="text-muted-foreground text-3xs min-w-0">
          <TruncatedText>
            {skillLabel(skillResourceTabSkill(tab))}
          </TruncatedText>
        </span>
      }
    />
  );
};

/** A built-in skill ships with Stella and has no row, so it is read-only. */
const BuiltInSkillResourcePanel = ({
  tab,
  onClose,
}: SkillResourcePanelProps) => (
  <div className="bg-background flex h-full min-h-0 min-w-0 flex-1 flex-col">
    <InspectorTabHeader
      label={basenameOf(tab.resourcePath)}
      matter={<SkillResourceTabMatter tab={tab} />}
      onClose={onClose}
    />
    <SkillResourcePreview
      content={tab.content}
      renderMode={detectSkillFileRenderMode(tab.mimeType, tab.resourcePath)}
    />
  </div>
);

type InstalledSkillResourcePanelProps = {
  tab: InstalledSkillResourceTab;
  onClose: () => void;
};

const InstalledSkillResourcePanel = ({
  tab,
  onClose,
}: InstalledSkillResourcePanelProps) => {
  const t = useTranslations();
  const path = skillTabPath(tab);
  const renderMode = detectSkillFileRenderMode(tab.mimeType, tab.resourcePath);
  const { access, detail, state } = useSkillView({
    lookAtDraft: tab.state === "draft",
    skillId: tab.skillId,
  });
  const data = detail.isSuccess ? detail.data : undefined;
  const storedFile = data?.resources.find((file) => file.path === path);
  const source = tab.target === "body" ? data?.body : storedFile?.content;
  // The newest read that has exactly this text names the copy it is part of.
  // A chat preview has no version of its own.
  const copyVersion =
    source === tab.content ? data?.copyVersion : tab.copyVersion;
  const text = useSkillText(tab.skillId);
  const file = useSkillFileText({
    path,
    stored: { content: tab.content, copyVersion },
    text,
  });
  const isText =
    renderMode !== "pdf" &&
    !storedFile?.originalMediaType &&
    !isKnownBinaryResourcePath(tab.resourcePath);
  const conflict = (
    <>
      <SkillTextConflict
        path={path}
        skill={data}
        skillId={tab.skillId}
        text={text}
      />
      <SkillSaveFailure onTryAgain={text.owner.settle} text={text} />
    </>
  );

  // The instructions gate themselves: non-managers still get them,
  // read-only, to comment and propose. The other files have no proposal flow,
  // so only a manager gets an editor for them.
  if (
    tab.target === "body" &&
    renderMode === "markdown" &&
    tab.origin !== "bundled"
  ) {
    return (
      <SkillBodyPanel
        conflict={conflict}
        file={file}
        key={tab.id}
        onClose={onClose}
        state={state}
        tab={tab}
      />
    );
  }

  const canEdit = isText && tab.origin !== "bundled" && access === "content";
  const usesMarkdownEditor = canEdit && renderMode === "markdown";
  return (
    <div className="bg-background flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <InspectorTabHeader
        label={basenameOf(tab.resourcePath)}
        matter={<SkillResourceTabMatter tab={tab} />}
        onClose={onClose}
      />
      {conflict}
      <FileViewerWithAI
        className="flex min-h-0 flex-1 flex-col"
        activeSkillFile={{
          content: file.content,
          path,
          skillId: tab.skillId,
          state,
        }}
        overlayActivation={
          isText && tab.origin !== "bundled" && storedFile !== undefined
            ? FILE_CHAT_OVERLAY_ACTIVATION.active
            : FILE_CHAT_OVERLAY_ACTIVATION.deferred
        }
      >
        <div
          className="flex min-h-0 flex-1 flex-col"
          {...(canEdit ? DOCKED_COMPOSER_CLEARANCE : {})}
        >
          {usesMarkdownEditor ? (
            <MarkdownHybridEditor
              allowsImageSource={isSafeMarkdownPreviewImageSrc}
              // The text is unsaved from the first keystroke.
              changeEmission="immediate"
              key={file.editorKey}
              label={t("markdownEditor.rawLabel")}
              markdown={toEditorMarkdown(file.content)}
              onMarkdownChange={(markdown) =>
                file.edit(toStoredMarkdown(markdown, file.content))
              }
              onOpenLink={openIsolatedWindow}
            />
          ) : (
            <SkillResourceBody
              content={file.content}
              draft={file.content}
              editing={canEdit}
              editLabel={tab.resourcePath}
              onDraftChange={file.edit}
              renderMode={renderMode}
            />
          )}
        </div>
      </FileViewerWithAI>
    </div>
  );
};

type SkillBodyPanelProps = InstalledSkillResourcePanelProps &
  Pick<Parameters<typeof SkillBodyWorkspace>[0], "state"> & {
    conflict: ReactNode;
    file: ReturnType<typeof useSkillFileText>;
  };

/** The instructions beside another page, their review in the tab's header. */
const SkillBodyPanel = ({
  conflict,
  file: { content, edit, editorKey, replace },
  onClose,
  state,
  tab,
}: SkillBodyPanelProps) => {
  const t = useTranslations();
  const review = useSkillBodyReview({
    onRestoreBody: (markdown) => replace(toStoredMarkdown(markdown, content)),
    skillId: tab.skillId,
  });
  const actions = useSkillReviewActions(review, {
    listsProposals: "none-open",
  });
  return (
    <div className="bg-background flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <InspectorTabHeader
        actions={[
          {
            id: "review",
            requires: AVAILABLE_EVERYWHERE,
            render: () => (
              <EntityActions actions={actions} label={t("common.actions")}>
                <div className="flex items-center gap-1">
                  <RevisionMenu review={review} />
                  {countOpenProposals(review.proposals) > 0 && (
                    <ProposalMenu
                      authorName={review.authorName}
                      compact={false}
                      onOpenProposal={review.openProposal}
                      openProposalId={review.openProposalId}
                      proposals={review.proposals}
                    />
                  )}
                  <EntityActionsButton />
                </div>
              </EntityActions>
            ),
          },
        ]}
        label={basenameOf(tab.resourcePath)}
        matter={<SkillResourceTabMatter tab={tab} />}
        onClose={onClose}
      />
      {conflict}
      <SkillBodyWorkspace
        editorKey={editorKey}
        frontmatterLength={splitFrontmatter(content).frontmatter.length}
        liveMarkdown={toEditorMarkdown(content)}
        onPersistBody={(markdown) => edit(toStoredMarkdown(markdown, content))}
        review={review}
        skillId={tab.skillId}
        state={state}
      />
    </div>
  );
};
