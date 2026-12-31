import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { isKnownBinaryResourcePath } from "@stll/skills/format";
import { Button } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { SkillFileScroll } from "@/components/inspector/skill-history/skill-file-scroll";
import {
  type SkillText,
  useSkillFileText,
} from "@/components/inspector/skill-history/use-skill-text";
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

import {
  type SkillFileInstructions,
  useFileInstruction,
} from "./skill-file-instructions";
import { downloadSkillFile } from "./skill-resource-row";

type SkillFileWorkspaceProps = {
  /** Names the copy of the skill the file was read from. */
  copyVersion: string | undefined;
  editable: boolean;
  fileInstructions: SkillFileInstructions;
  file: {
    content: string;
    id: string;
    originalMediaType?: string | undefined;
    path: string;
  };
  skillId: string;
  state: SkillState;
  text: SkillText;
};

/** One of a skill's files in the page, in the editor the side panel uses. */
export const SkillFileWorkspace = ({
  copyVersion,
  editable,
  fileInstructions,
  file: { content: stored, id, originalMediaType, path },
  skillId,
  state,
  text: skillText,
}: SkillFileWorkspaceProps) => {
  const t = useTranslations();
  const instruction = useFileInstruction(fileInstructions, id);
  const { content, edit, editorKey } = useSkillFileText({
    path,
    stored: { content: stored, copyVersion },
    text: skillText,
  });
  const mode = detectSkillFileRenderMode("", path);
  const isText =
    mode !== "pdf" &&
    originalMediaType === undefined &&
    !isKnownBinaryResourcePath(path);
  const canEdit = editable && isText;

  const text: ReactNode =
    canEdit && mode === "markdown" ? (
      <MarkdownHybridEditor
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        // The page saves after a pause; it learns of the text at once.
        changeEmission="immediate"
        key={editorKey}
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
      activeSkillFile={{ content, instruction, path, skillId, state }}
      className="flex h-auto min-h-0 flex-1 flex-col"
      overlayActivation={
        isText
          ? FILE_CHAT_OVERLAY_ACTIVATION.active
          : FILE_CHAT_OVERLAY_ACTIVATION.deferred
      }
    >
      <SkillFileScroll>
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
      </SkillFileScroll>
    </FileViewerWithAI>
  );
};
