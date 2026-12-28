import { useTranslations } from "use-intl";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { MarkdownPreview } from "@/components/markdown-preview";
import { isMarkdownFile } from "@/lib/consts";

// The one way a skill's files are shown and typed in, beside the page and in
// it.

export type SkillFileRenderMode = "markdown" | "text" | "pdf";

export const detectSkillFileRenderMode = (
  mimeType: string,
  resourcePath: string,
): SkillFileRenderMode => {
  const mime = mimeType.toLowerCase();
  if (mime === PDF_MIME_TYPE || resourcePath.toLowerCase().endsWith(".pdf")) {
    return "pdf";
  }
  if (isMarkdownFile({ fileName: resourcePath, mimeType })) {
    return "markdown";
  }
  return "text";
};

type SkillResourceBodyProps = {
  content: string;
  draft: string;
  editing: boolean;
  editLabel: string;
  onDraftChange: (next: string) => void;
  renderMode: SkillFileRenderMode;
};

export const SkillResourceBody = ({
  content,
  draft,
  editing,
  editLabel,
  onDraftChange,
  renderMode,
}: SkillResourceBodyProps) => {
  if (editing && renderMode !== "pdf") {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <Textarea
          aria-label={editLabel}
          className="min-h-full flex-1 font-mono"
          onChange={(event) => onDraftChange(event.currentTarget.value)}
          size="sm"
          value={draft}
        />
      </div>
    );
  }
  return <SkillResourcePreview content={content} renderMode={renderMode} />;
};

type SkillResourcePreviewProps = {
  content: string;
  renderMode: SkillFileRenderMode;
};

export const SkillResourcePreview = ({
  content,
  renderMode,
}: SkillResourcePreviewProps) => {
  const t = useTranslations();
  if (renderMode === "pdf") {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p className="text-muted-foreground max-w-sm text-center text-sm">
          {t("knowledge.agentSkills.pdfPreviewSoon")}
        </p>
      </div>
    );
  }
  return (
    <ScrollArea className="min-h-0 flex-1">
      <article className="px-4 py-3 text-sm" {...DOCKED_COMPOSER_CLEARANCE}>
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
