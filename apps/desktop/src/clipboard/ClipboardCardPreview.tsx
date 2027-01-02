import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { ScrollArea, ScrollAreaContent } from "@stll/ui/scroll-area";
import { SEARCH_HIT_MARK, TextMark } from "@stll/ui/text-mark";
import { cn } from "@stll/ui/utils";

import {
  CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS,
  clipboardSearchPreviewText,
  highlightClipboardText,
} from "./clipboard-logic";
import type { ClipboardSearchOptions } from "./clipboard-logic";
import type { ClipboardCopyFormat, ClipboardItem } from "./clipboard-types";
import { ClipboardImagePreview } from "./ClipboardImagePreview";
import type { ClipboardImagePreviewStatus } from "./ClipboardImagePreview";

type ClipboardCardPreviewProps = {
  /** "plainText" shows how a formatted clip pastes without its formatting. */
  format: ClipboardCopyFormat;
  imagePreviewRetryToken: number;
  item: ClipboardItem;
  onImagePreviewStatusChange: (status: ClipboardImagePreviewStatus) => void;
  query: string;
  searchOptions: ClipboardSearchOptions;
};

export const ClipboardCardPreview = ({
  format,
  imagePreviewRetryToken,
  item,
  onImagePreviewStatusChange,
  query,
  searchOptions,
}: ClipboardCardPreviewProps) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState(false);
  const t = useTranslations("clipboard");
  if (item.type === "image") {
    return (
      <div className="size-full" dir="auto">
        <ClipboardImagePreview
          alt={item.name ?? t("image")}
          id={item.id}
          onStatusChange={onImagePreviewStatusChange}
          retryToken={imagePreviewRetryToken}
          surface="timeline"
        />
      </div>
    );
  }
  const rendersHtml =
    item.type === "formattedText" && format === "original" && !query;
  const previewClassName = cn(
    "clipboard-card-text text-foreground text-sm leading-5 text-pretty wrap-break-word",
    // HTML collapses its source whitespace; only plain text (and <pre>) keeps it.
    rendersHtml
      ? "clipboard-html [&_blockquote]:border-s-2 [&_blockquote]:ps-3 [&_code]:font-mono [&_li]:ms-4 [&_ol]:list-decimal [&_pre]:whitespace-pre-wrap [&_strong]:font-semibold [&_ul]:list-disc"
      : "whitespace-pre-wrap tab-4",
  );
  return (
    <ScrollArea
      axis="vertical"
      className="flex-1"
      key={query}
      scrollbarClassName="mt-4"
      scrollbarGutter
      viewportRef={viewportRef}
      onPointerEnter={() => setReading(true)}
      onPointerLeave={() => {
        if (viewportRef.current) {
          viewportRef.current.scrollTop = 0;
        }
        setReading(false);
      }}
      onClick={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-slot="scroll-area-scrollbar"]')
        ) {
          event.stopPropagation();
        }
      }}
      onWheel={(event) => {
        const viewport = viewportRef.current;
        if (viewport && viewport.scrollHeight > viewport.clientHeight) {
          event.stopPropagation();
        }
      }}
    >
      {rendersHtml ? (
        <ScrollAreaContent
          className={previewClassName}
          dir="auto"
          dangerouslySetInnerHTML={{
            // safe-html: Rust ammonia::Builder removes active content and permits only the semantic formatting tags declared in clipboard.rs before IPC.
            __html: item.html,
          }}
        />
      ) : (
        <ScrollAreaContent className={previewClassName} dir="auto">
          <ClipboardText
            item={item}
            query={query}
            reading={reading}
            searchOptions={searchOptions}
          />
        </ScrollAreaContent>
      )}
    </ScrollArea>
  );
};

type ClipboardTextProps = Pick<
  ClipboardCardPreviewProps,
  "query" | "searchOptions"
> & {
  item: Exclude<ClipboardItem, { type: "image" }>;
  reading: boolean;
};

const ClipboardText = ({
  item,
  query,
  reading,
  searchOptions,
}: ClipboardTextProps) => {
  if (!query) {
    return reading
      ? item.plainText
      : item.plainText.slice(0, CLIPBOARD_CARD_PREVIEW_MAX_CHARACTERS);
  }

  const { start, text } = clipboardSearchPreviewText(
    item,
    query,
    searchOptions,
  );
  const highlightedText = highlightClipboardText(text, query, searchOptions);
  return (
    <>
      {reading
        ? item.plainText.slice(0, start)
        : start > 0 && (
            <span aria-hidden="true" className="text-muted-foreground">
              {"… "}
            </span>
          )}
      <span
        key={reading ? "reading" : "preview"}
        ref={reading && start > 0 ? revealSearchWindow : undefined}
      >
        {highlightedText.map((segment) =>
          segment.match ? (
            <TextMark {...SEARCH_HIT_MARK} key={segment.start}>
              {segment.text}
            </TextMark>
          ) : (
            <span key={segment.start}>{segment.text}</span>
          ),
        )}
      </span>
      {reading && item.plainText.slice(start + text.length)}
    </>
  );
};

// Inserting the preceding text should leave the search hit in view.
const revealSearchWindow = (anchor: HTMLSpanElement | null) => {
  const viewport = anchor?.closest('[data-slot="scroll-area-viewport"]');
  if (anchor && viewport) {
    viewport.scrollTop +=
      anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  }
};
