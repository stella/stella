import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { isKnownBinaryResourcePath } from "@stll/skills/format";
import { Button } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { useSkillFileBuffer } from "@/components/inspector/skill-history/skill-file-buffers";
import {
  detectSkillFileRenderMode,
  SkillResourceBody,
} from "@/components/inspector/skill-resource-content";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import {
  toEditorMarkdown,
  toStoredMarkdown,
} from "@/components/skill-body-markdown";
import { detached } from "@/lib/detached";
import { openIsolatedWindow } from "@/lib/open-isolated-window";

import { downloadSkillFile } from "./skill-resource-row";

type SkillFileWorkspaceProps = {
  /** Text typed here that the server does not hold yet. */
  draft: string | undefined;
  editable: boolean;
  file: {
    content: string;
    id: string;
    originalMediaType?: string | undefined;
    path: string;
  };
  onEdit: (content: string) => void;
  skillId: string;
  state: SkillState;
};

/** One of a skill's files in the page, in the editor the side panel uses. */
export const SkillFileWorkspace = ({
  draft,
  editable,
  file: { content: stored, id, originalMediaType, path },
  onEdit,
  skillId,
  state,
}: SkillFileWorkspaceProps) => {
  const t = useTranslations();
  const content = draft ?? stored;
  // The Markdown editor reads its text once per mount, so text that did not
  // come from it needs a fresh instance.
  const [typed, setTyped] = useState({ from: content, text: content });
  const seed = typed.text === content ? typed.from : content;
  const edit = (next: string) => {
    setTyped({ from: seed, text: next });
    onEdit(next);
  };
  const editor = useSkillFileBuffer(skillId, path, content);
  const mode = detectSkillFileRenderMode("", path);
  const isText =
    mode !== "pdf" &&
    originalMediaType === undefined &&
    !isKnownBinaryResourcePath(path);
  const canEdit = editable && isText;

  const text: ReactNode =
    canEdit && mode === "markdown" ? (
      <MarkdownHybridEditor
        ref={editor}
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        // The page saves after a pause; it learns of the text at once.
        changeEmission="immediate"
        key={seed}
        label={t("markdownEditor.rawLabel")}
        markdown={toEditorMarkdown(content)}
        onMarkdownChange={(markdown) =>
          edit(toStoredMarkdown(markdown, content))
        }
        onOpenLink={openIsolatedWindow}
      />
    ) : (
      <SkillResourceBody
        content={content}
        draft={content}
        editing={canEdit}
        editLabel={path}
        onDraftChange={edit}
        renderMode={mode}
      />
    );

  return (
    <FileViewerWithAI
      activeSkillFile={{ content, path, skillId, state }}
      className="flex h-auto min-h-0 flex-1 flex-col"
      overlayActivation={
        isText
          ? FILE_CHAT_OVERLAY_ACTIVATION.active
          : FILE_CHAT_OVERLAY_ACTIVATION.deferred
      }
    >
      <div
        className="flex min-h-64 flex-1 flex-col"
        {...DOCKED_COMPOSER_CLEARANCE}
      >
        {!isText && (
          <div className="px-4 pt-3">
            <Button
              onClick={() =>
                detached(
                  downloadSkillFile(
                    {
                      fileName: path.split("/").at(-1) ?? path,
                      id,
                      skillId,
                      state,
                    },
                    t("knowledge.agentSkills.resourceDownloadFailed"),
                  ),
                  "skill-file.download",
                )
              }
              size="sm"
              variant="outline"
            >
              <DownloadIcon />
              {t("common.download")}
            </Button>
          </div>
        )}
        {text}
      </div>
    </FileViewerWithAI>
  );
};
