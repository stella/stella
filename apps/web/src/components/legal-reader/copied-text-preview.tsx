import type { SelectionCopyText } from "@stll/citations/quoted-copy";
import { PreviewPane } from "@stll/ui/preview-pane";

/**
 * What a copy choice writes, shown before it is copied: every copy menu
 * previews through this, so a title in italics looks as it will be pasted.
 */
export const CopiedTextPreview = ({
  segments,
}: Pick<SelectionCopyText, "segments">) => (
  <PreviewPane className="w-full" overflow="scroll">
    <p className="text-foreground text-2xs leading-snug whitespace-pre-wrap">
      {segments.map((segment) =>
        segment.emphasis ? (
          <em key={`emphasis:${segment.text}`}>{segment.text}</em>
        ) : (
          <span key={`plain:${segment.text}`}>{segment.text}</span>
        ),
      )}
    </p>
  </PreviewPane>
);
