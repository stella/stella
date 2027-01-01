import { type RefObject, useRef, useState } from "react";

import { readerBlockByAnchor } from "@stll/decision-reader/reader-landing";
import type { Block } from "@stll/legal-ast/document-ast";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { TruncatedText } from "@stll/ui/truncated-text";

import { readerBreadcrumbPaths } from "@/components/legal-reader/reader-breadcrumb-paths";
import { observeReaderBreadcrumb } from "@/components/legal-reader/reader-breadcrumb-scroll";
import { showReaderBlock } from "@/components/legal-reader/show-reader-block";

const readerViewport = (article: HTMLElement | null) =>
  article?.closest<HTMLElement>('[data-slot="reader-text-root"]');

/** Only the chapter in the reader has mounted targets for these jumps. */
export const ChapterHeadings = ({
  articleRef,
  blocks,
  onJump,
}: {
  articleRef: RefObject<HTMLElement | null>;
  blocks: readonly Block[];
  onJump: () => void;
}) => {
  const [active, setActive] = useState<string | null>(null);
  const outline = useRef<HTMLUListElement>(null);
  const { headings } = readerBreadcrumbPaths(blocks, "library");
  useExternalSyncEffect(() => {
    const list = outline.current;
    if (!list) {
      return;
    }
    const current =
      active === null
        ? list.parentElement?.querySelector('[aria-current="page"]')
        : list.querySelector('[aria-current="location"]');
    current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  useExternalSyncEffect(() => {
    const content = articleRef.current;
    const viewport = readerViewport(content);
    if (!content || !viewport || headings.length === 0) {
      return undefined;
    }
    return observeReaderBreadcrumb({
      content,
      viewport,
      anchors: headings.map(({ anchorId }) => anchorId),
      onAnchorChange: setActive,
    });
  }, [articleRef, headings]);

  if (headings.length === 0) {
    return null;
  }
  return (
    <ul ref={outline} className="flex flex-col gap-0.5 ps-4">
      {headings.map(({ anchorId, title }) => (
        <li key={anchorId}>
          <Button
            aria-current={active === anchorId ? "location" : undefined}
            className="h-auto w-full justify-start text-start"
            layout="wrap"
            onClick={() => {
              const content = articleRef.current;
              const viewport = readerViewport(content);
              if (!content || !viewport) {
                return;
              }
              const target = readerBlockByAnchor(content, anchorId);
              if (target) {
                showReaderBlock(target, viewport);
                onJump();
              }
            }}
            size="xs"
            variant={active === anchorId ? "secondary" : "ghost"}
          >
            <TruncatedText lines={2}>{title}</TruncatedText>
          </Button>
        </li>
      ))}
    </ul>
  );
};
