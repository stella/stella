import type { ReactNode } from "react";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { ScrollArea } from "@stll/ui/scroll-area";

import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { openIsolatedWindow } from "@/lib/open-isolated-window";

type SkillFileDiffProps = {
  baseline: string;
  heading?: ReactNode;
  label: string;
  text: string;
};

/** One skill file as it would become, marked against what it is. */
export const SkillFileDiff = ({
  baseline,
  heading,
  label,
  text,
}: SkillFileDiffProps) => (
  <section className="flex flex-col gap-2">
    {heading}
    <ScrollArea className="max-h-80 min-h-24">
      <MarkdownHybridEditor
        label={label}
        allowsImageSource={isSafeMarkdownPreviewImageSrc}
        onOpenLink={openIsolatedWindow}
        baseline={baseline}
        markdown={text}
        onMarkdownChange={() => undefined}
        readOnly
      />
    </ScrollArea>
  </section>
);
