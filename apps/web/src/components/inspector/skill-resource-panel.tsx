import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";
import { PencilIcon, SaveIcon, XIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { MarkdownPreview } from "@/components/markdown-preview";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import {
  splitFrontmatter,
  toEditorMarkdown,
  toStoredMarkdown,
} from "@/components/skill-body-markdown";
import Tooltip from "@/components/tooltip";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isMarkdownFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useSkillLabel } from "@/lib/knowledge/built-in-skills";
import { knowledgeKeys, skillDetailOptions } from "@/lib/knowledge/queries";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { AVAILABLE_EVERYWHERE } from "@/lib/platform/requirements.logic";
import { toSafeId } from "@/lib/safe-id";

import { skillResourceTabSkill } from "./inspector-active-skill";
import { BUILT_IN_SKILL_ORIGIN } from "./inspector-store-types";
import type { InstalledSkillResourceTab } from "./inspector-store-types";
import { InspectorTabHeader } from "./inspector-tab-header";
import type { SkillResourceTab } from "./inspector-tabs-store";
import { useInspectorTabsStore } from "./inspector-tabs-store";
import {
  createSerializedSaver,
  type SerializedSaveContext,
} from "./skill-history/serialized-save";
import { SkillBodyWorkspace } from "./skill-history/skill-body-workspace";
import { useSkillEditAccess } from "./skill-history/use-skill-edit-access";
import { acknowledgeSkillFile } from "./skill-history/use-skill-writes";

type RenderMode = "markdown" | "text" | "pdf";

const detectRenderMode = (
  mimeType: string,
  resourcePath: string,
): RenderMode => {
  const mime = mimeType.toLowerCase();
  if (mime === PDF_MIME_TYPE || resourcePath.toLowerCase().endsWith(".pdf")) {
    return "pdf";
  }
  if (isMarkdownFile({ fileName: resourcePath, mimeType })) {
    return "markdown";
  }
  return "text";
};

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
    <InstalledSkillResourcePanel onClose={onClose} tab={tab} />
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
}: SkillResourcePanelProps) => {
  const t = useTranslations();
  return (
    <div className="bg-background flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <InspectorTabHeader
        label={basenameOf(tab.resourcePath)}
        matter={<SkillResourceTabMatter tab={tab} />}
        onClose={onClose}
      />
      <SkillResourcePreview
        content={tab.content}
        pdfPlaceholder={t("knowledge.agentSkills.pdfPreviewSoon")}
        renderMode={detectRenderMode(tab.mimeType, tab.resourcePath)}
      />
    </div>
  );
};

type SkillResourceSave = {
  tab: Pick<
    InstalledSkillResourceTab,
    "content" | "resourcePath" | "target" | "skillId" | "updatedAt"
  >;
  markdown: string;
};

type InstalledSkillResourcePanelProps = {
  tab: InstalledSkillResourceTab;
  onClose: () => void;
};

const InstalledSkillResourcePanel = ({
  tab,
  onClose,
}: InstalledSkillResourcePanelProps) => {
  const t = useTranslations();
  const updateSkillResourceTabContent = useInspectorTabsStore(
    (s) => s.updateSkillResourceTabContent,
  );

  const renderMode = detectRenderMode(tab.mimeType, tab.resourcePath);
  const access = useSkillEditAccess(tab.skillId);
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const saved = (
    skillId: string,
    target: InstalledSkillResourceTab["target"],
    previous: string,
    updatedAt: string,
  ) => {
    if (target === "resource") {
      acknowledgeSkillFile({ skillId, expectedUpdatedAt: previous, updatedAt });
    }
    detached(
      queryClient.invalidateQueries({
        queryKey: skillDetailOptions(
          user.activeOrganizationId,
          user.id,
          skillId,
        ).queryKey,
      }),
      "skill-resource.refresh",
    );
  };
  const detail = useQuery(
    skillDetailOptions(user.activeOrganizationId, user.id, tab.skillId),
  );
  const data = detail.isSuccess ? detail.data : undefined;
  // Chat previews can predate the detail read. Only pair an unversioned
  // preview with a read that contains exactly the same text.
  const source =
    tab.target === "body"
      ? data?.body
      : data?.resources.find((file) => file.path === tab.resourcePath)?.content;
  const expectedUpdatedAt =
    tab.updatedAt ?? (source === tab.content ? data?.updatedAt : undefined);
  const [acknowledged] = useState(
    () => new WeakMap<SkillResourceSave, string>(),
  );
  // The SKILL.md body workspace gates itself: non-managers still get it,
  // read-only, to comment and propose. Companion files have no proposal flow,
  // so only a manager gets an editor for them.
  const isEditable =
    renderMode !== "pdf" &&
    tab.origin !== "bundled" &&
    (tab.target === "body" || access === "content");
  // Markdown edits in the shared hybrid editor (auto-saving), so the ICP
  // never leaves the formatted view; syntax only shows on the block being edited.
  // Other text files keep the raw editor below.
  const protectedContent =
    access === "content" && data?.reviewPolicy === "second_admin";
  const useHybridEditor =
    renderMode === "markdown" &&
    isEditable &&
    (!protectedContent || tab.target === "body");
  const [submitted, setSubmitted] = useState(0);
  const proposed = (skillId: string, proposalId: string | undefined) => {
    if (!proposalId) {
      return false;
    }
    detached(
      queryClient.invalidateQueries({
        queryKey: knowledgeKeys.skills.proposals(
          user.activeOrganizationId,
          user.id,
          skillId,
        ),
      }),
      "skill-resource.proposal",
    );
    stellaToast.add({
      type: "success",
      title: t("knowledge.agentSkills.reviewSaved"),
    });
    return true;
  };

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(tab.content);
  const [saving, setSaving] = useState(false);

  // Reset the editor when the underlying tab identity or server content
  // changes (a key-reset belongs on the parent panel, outside this batch).
  // Adjusting state during render avoids the extra commit + cascading render.
  const tabSyncKey = `${tab.id}\0${tab.content}`;
  const [prevTabSyncKey, setPrevTabSyncKey] = useState(tabSyncKey);
  if (prevTabSyncKey !== tabSyncKey) {
    setPrevTabSyncKey(tabSyncKey);
    setEditing(false);
    setDraft(tab.content);
  }

  const save = async () => {
    if (saving) {
      return;
    }
    if (!expectedUpdatedAt) {
      notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
      return;
    }
    setSaving(true);
    const nextContent = draft;
    const skill = api.skills({ skillId: toSafeId<"agentSkill">(tab.skillId) });
    // The SKILL.md body lives on the skill row; companion files are separate
    // resource rows. Same panel, two save endpoints.
    const response =
      tab.target === "body"
        ? await skill.patch({ body: nextContent, expectedUpdatedAt })
        : await skill.resources.patch({
            path: tab.resourcePath,
            content: nextContent,
            expectedUpdatedAt,
          });
    setSaving(false);
    if (response.error) {
      const error = toAPIError(response.error);
      notifyUserError(error, t("common.unexpectedError"), {
        description: error.message,
      });
      return;
    }
    if (proposed(tab.skillId, response.data.proposalId)) {
      setEditing(false);
      setDraft((current) => (current === nextContent ? tab.content : current));
      setSubmitted((generation) => generation + 1);
      return;
    }
    saved(tab.skillId, tab.target, expectedUpdatedAt, response.data.updatedAt);
    updateSkillResourceTabContent(tab.id, nextContent, response.data.updatedAt);
    setEditing(false);
    stellaToast.add({
      title: t("common.save"),
      type: "success",
    });
  };

  const cancelEdit = () => {
    setDraft(tab.content);
    setEditing(false);
  };

  // Keep the tab snapshot for the whole batch: a save can outlive a tab switch.
  const writeMarkdown = useLatestCallback(
    async (
      tabId: InstalledSkillResourceTab["id"],
      { markdown }: SkillResourceSave,
      { initialValue, hasPending }: SerializedSaveContext<SkillResourceSave>,
    ) => {
      const { content, resourcePath, target, skillId } = initialValue.tab;
      const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
      const base = acknowledged.get(initialValue) ?? initialValue.tab.updatedAt;
      if (!base) {
        notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
        return;
      }
      const stored = toStoredMarkdown(markdown, content);
      const response =
        target === "body"
          ? await skill.patch({ body: stored, expectedUpdatedAt: base })
          : await skill.resources.patch({
              path: resourcePath,
              content: stored,
              expectedUpdatedAt: base,
            });
      if (response.error) {
        if (hasPending()) {
          return;
        }
        const error = toAPIError(response.error);
        notifyUserError(error, t("common.unexpectedError"), {
          description: error.message,
        });
        return;
      }
      if (proposed(skillId, response.data.proposalId)) {
        return;
      }
      saved(skillId, target, base, response.data.updatedAt);
      acknowledged.set(initialValue, response.data.updatedAt);
      updateSkillResourceTabContent(tabId, stored, response.data.updatedAt);
    },
  );
  const [saveMarkdown] = useState(() => createSerializedSaver(writeMarkdown));
  const persistMarkdown = (markdown: string) => {
    // Unmount flushes a debounced edit. A replaced editor no longer owns
    // this file, but ordinary tab switches must still save their draft.
    const current = useInspectorTabsStore
      .getState()
      .tabs.find((entry) => entry.id === tab.id);
    if (
      current?.type === "skill-resource" &&
      current.editorGeneration !== tab.editorGeneration
    ) {
      return;
    }
    if (protectedContent) {
      setDraft(toStoredMarkdown(markdown, tab.content));
      return;
    }
    saveMarkdown(tab.id, {
      tab: {
        updatedAt: expectedUpdatedAt,
        content: tab.content,
        resourcePath: tab.resourcePath,
        target: tab.target,
        skillId: tab.skillId,
      },
      markdown,
    });
  };

  // The body was replaced wholesale by something other than the editor (an
  // accepted proposal). The server already holds it; only the open tab needs
  // to catch up, and the frontmatter stays the metadata the form owns.
  const adoptBody = (editorMarkdown: string) => {
    updateSkillResourceTabContent(
      tab.id,
      toStoredMarkdown(editorMarkdown, tab.content),
    );
  };

  const restoreBody = (editorMarkdown: string) => {
    persistMarkdown(editorMarkdown);
    if (protectedContent) {
      return;
    }
    updateSkillResourceTabContent(
      tab.id,
      toStoredMarkdown(editorMarkdown, tab.content),
      expectedUpdatedAt,
    );
  };

  const renderContentPane = () => {
    const hybridSkillId = useHybridEditor ? tab.skillId : null;
    if (hybridSkillId === null) {
      return (
        <SkillResourceBody
          content={tab.content}
          draft={draft}
          editing={editing}
          editLabel={t("common.edit")}
          onDraftChange={setDraft}
          pdfPlaceholder={t("knowledge.agentSkills.pdfPreviewSoon")}
          renderMode={renderMode}
        />
      );
    }
    if (tab.target === "body") {
      return (
        <SkillBodyWorkspace
          frontmatterLength={splitFrontmatter(tab.content).frontmatter.length}
          key={`${tab.id}:${submitted}`}
          liveMarkdown={toEditorMarkdown(
            protectedContent ? draft : tab.content,
          )}
          onAdoptBody={adoptBody}
          onPersistBody={persistMarkdown}
          onRestoreBody={restoreBody}
          skillId={hybridSkillId}
        />
      );
    }
    return (
      <MarkdownHybridEditor
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        label={t("markdownEditor.rawLabel")}
        onOpenLink={openIsolatedWindow}
        key={`${tab.id}:${String(tab.editorGeneration ?? 0)}`}
        markdown={toEditorMarkdown(tab.content)}
        onMarkdownChange={persistMarkdown}
      />
    );
  };

  return (
    <div className="bg-background flex h-full min-h-0 min-w-0 flex-1 flex-col">
      <SkillResourceHeader
        tab={tab}
        onClose={onClose}
        isEditable={isEditable}
        useHybridEditor={useHybridEditor}
        editing={editing}
        saving={saving}
        dirty={draft !== tab.content}
        protectedContent={protectedContent}
        cancelEdit={cancelEdit}
        startEdit={() => {
          setDraft(tab.content);
          setEditing(true);
        }}
        save={save}
      />
      {renderContentPane()}
    </div>
  );
};

const SkillResourceHeader = ({
  tab,
  onClose,
  isEditable,
  useHybridEditor,
  editing,
  saving,
  dirty,
  protectedContent,
  cancelEdit,
  startEdit,
  save,
}: InstalledSkillResourcePanelProps & {
  isEditable: boolean;
  useHybridEditor: boolean;
  editing: boolean;
  saving: boolean;
  dirty: boolean;
  protectedContent: boolean;
  cancelEdit: () => void;
  startEdit: () => void;
  save: () => Promise<void>;
}) => {
  const t = useTranslations();
  const saveLabel = protectedContent
    ? t("knowledge.agentSkills.reviewSave")
    : t("common.save");
  return (
    <>
      <InspectorTabHeader
        actions={
          isEditable && !useHybridEditor
            ? [
                {
                  id: "edit",
                  requires: AVAILABLE_EVERYWHERE,
                  render: () => (
                    <div className="flex items-center gap-1">
                      {editing ? (
                        <>
                          <Button
                            aria-label={t("common.cancel")}
                            disabled={saving}
                            disabledReason={t("common.saving")}
                            onClick={cancelEdit}
                            size="xs"
                            variant="ghost"
                          >
                            <XIcon className="size-3.5" />
                            {t("common.cancel")}
                          </Button>
                          <Button
                            aria-label={saveLabel}
                            disabled={saving || !dirty}
                            disabledReason={
                              saving
                                ? t("common.saving")
                                : t("common.noChangesToSave")
                            }
                            onClick={() => {
                              detached(save(), "skill-resource-panel.save");
                            }}
                            size="xs"
                          >
                            <SaveIcon className="size-3.5" />
                            {saveLabel}
                          </Button>
                        </>
                      ) : (
                        <Button
                          aria-label={t("common.edit")}
                          onClick={startEdit}
                          size="xs"
                          variant="ghost"
                        >
                          <PencilIcon className="size-3.5" />
                          {t("common.edit")}
                        </Button>
                      )}
                    </div>
                  ),
                },
              ]
            : []
        }
        label={basenameOf(tab.resourcePath)}
        matter={<SkillResourceTabMatter tab={tab} />}
        onClose={onClose}
      />
      {protectedContent && (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <p className="text-muted-foreground min-w-0 flex-1 text-xs">
            {t("knowledge.agentSkills.reviewNotice")}
          </p>
          {useHybridEditor && (
            <Button
              size="xs"
              disabled={saving || !dirty}
              disabledReason={
                saving ? t("common.saving") : t("common.noChangesToSave")
              }
              onClick={() => detached(save(), "skill-resource-panel.propose")}
            >
              {saveLabel}
            </Button>
          )}
        </div>
      )}
    </>
  );
};

type SkillResourceBodyProps = {
  content: string;
  draft: string;
  editing: boolean;
  editLabel: string;
  onDraftChange: (next: string) => void;
  pdfPlaceholder: string;
  renderMode: RenderMode;
};

const SkillResourceBody = ({
  content,
  draft,
  editing,
  editLabel,
  onDraftChange,
  pdfPlaceholder,
  renderMode,
}: SkillResourceBodyProps) => {
  if (editing && renderMode !== "pdf") {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <Textarea
          aria-label={editLabel}
          className="min-h-full flex-1 font-mono text-xs"
          onChange={(event) => onDraftChange(event.currentTarget.value)}
          value={draft}
        />
      </div>
    );
  }
  return (
    <SkillResourcePreview
      content={content}
      pdfPlaceholder={pdfPlaceholder}
      renderMode={renderMode}
    />
  );
};

type SkillResourcePreviewProps = {
  content: string;
  pdfPlaceholder: string;
  renderMode: RenderMode;
};

const SkillResourcePreview = ({
  content,
  pdfPlaceholder,
  renderMode,
}: SkillResourcePreviewProps) => {
  if (renderMode === "pdf") {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p className="text-muted-foreground max-w-sm text-center text-sm">
          {pdfPlaceholder}
        </p>
      </div>
    );
  }
  return (
    <ScrollArea className="min-h-0 flex-1">
      <article className="px-4 py-3 text-sm">
        {renderMode === "markdown" ? (
          <MarkdownPreview>{content}</MarkdownPreview>
        ) : (
          <pre className="text-foreground font-mono text-xs whitespace-pre-wrap">
            {content}
          </pre>
        )}
      </article>
    </ScrollArea>
  );
};
