"use client";

import { lazy, Suspense } from "react";
import type { HTMLAttributes } from "react";

import { cn } from "@stll/ui/utils";

import { messageFallbackSegments } from "@/components/ai-elements/message-fallback.logic";
import type { MessageResponseProps } from "@/components/ai-elements/message-response";
import {
  MESSAGE_CONTENT_CLASS,
  type MessageAuthor,
  messageClassName,
} from "@/components/ai-elements/message.pending";
import { MarkdownReferenceChip } from "@/components/references/reference-chip";

type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: MessageAuthor;
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div className={cn(messageClassName(from), className)} {...props} />
);

type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div className={cn(MESSAGE_CONTENT_CLASS, className)} {...props}>
    {children}
  </div>
);

// Streamdown plus its `@streamdown/{cjk,math,mermaid}` plugins drag
// katex (~80 KB gz) and mermaid + cytoscape (~330 KB gz) into the
// bundle. Splitting them behind `lazy()` keeps that weight out of the
// entry chunk — the chunk only loads when an actual chat / AI-response
// surface mounts.
const LazyMessageResponse = lazy(async () => {
  const m = await import("@/components/ai-elements/message-response");
  return { default: m.MessageResponseImpl };
});

// The lazy chunk's stand-in shows what the renderer will: the parsed text,
// with reference links as the same chip, so neither the Markdown source nor
// an internal href ever paints between the two.
export const MessageResponseFallback = ({
  className,
  source,
}: {
  className: string | undefined;
  source: string;
}) => (
  <div className={cn("size-full whitespace-pre-wrap", className)} dir="auto">
    {messageFallbackSegments(source).map((segment, index) =>
      segment.type === "reference" ? (
        <MarkdownReferenceChip
          href={segment.href}
          interactive={false}
          // oxlint-disable-next-line react/no-array-index-key -- segments derive from one immutable source string; position is their identity.
          key={index}
        >
          {segment.label}
        </MarkdownReferenceChip>
      ) : (
        segment.text
      ),
    )}
  </div>
);

type MessageResponseSourceProps = Omit<MessageResponseProps, "children"> & {
  children: string;
  /**
   * The Markdown the fallback parses, when the renderer's plugins turn syntax
   * of their own (citation markers) into content the fallback cannot draw.
   */
  fallbackSource?: string | undefined;
};

export const MessageResponse = ({
  children,
  fallbackSource,
  ...props
}: MessageResponseSourceProps) => (
  <Suspense
    fallback={
      <MessageResponseFallback
        className={props.className}
        source={fallbackSource ?? children}
      />
    }
  >
    <LazyMessageResponse {...props}>{children}</LazyMessageResponse>
  </Suspense>
);
