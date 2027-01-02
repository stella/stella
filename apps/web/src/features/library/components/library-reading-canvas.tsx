import { type ReactNode, useState } from "react";

import { readerBlockByAnchor } from "@stll/decision-reader/reader-landing";
import { revealInTable } from "@stll/decision-reader/table-sideways";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { ReaderScrollViewport } from "@/components/legal-reader/legal-reader-controls.pending";
import { showReaderBlock } from "@/components/legal-reader/show-reader-block";
import type { useWebReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";

import { LibraryReadingPaper } from "./library-reading-paper.pending";

type LibraryReadingCanvasProps = {
  sectionId: string | null;
  children: ReactNode;
  textScale: ReturnType<typeof useWebReaderTextScale>;
  passage: string | null;
  query: string;
  matchIndex: number | null;
};

// The section owns the viewport. A cached section must start at the top
// just like a newly fetched one, even when both share the same block ids.
export const LibraryReadingCanvas = ({
  sectionId,
  children,
  textScale,
  query,
  passage,
  matchIndex,
}: LibraryReadingCanvasProps) => {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useExternalSyncEffect(() => {
    if (!viewport || !content || !passage) {
      return undefined;
    }
    const target = readerBlockByAnchor(content, passage);
    if (!target) {
      return undefined;
    }
    target.dataset["readerLanding"] = "";
    showReaderBlock(target, viewport);
    return () => {
      delete target.dataset["readerLanding"];
    };
  }, [viewport, content, passage]);
  useExternalSyncEffect(() => {
    if (!viewport || !content || matchIndex === null) {
      return;
    }
    const match = content.querySelector(
      `[data-reader-match-index="${String(matchIndex)}"]`,
    );
    if (match) {
      showReaderBlock(match, viewport);
      revealInTable({
        behavior: "instant",
        element: match,
        rect: match.getBoundingClientRect(),
      });
    }
  }, [viewport, content, matchIndex, query]);

  return (
    <ReaderScrollViewport
      key={sectionId}
      ref={setViewport}
      {...textScale.rootProps}
    >
      <LibraryReadingPaper ref={setContent}>{children}</LibraryReadingPaper>
    </ReaderScrollViewport>
  );
};
