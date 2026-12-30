"use client";

import type { HTMLAttributes, ReactElement } from "react";

import { loadOnce } from "@stll/concurrency/load-once";
import { useMountEffect } from "@stll/ui/effects";
import { cn } from "@stll/ui/utils";

import { messageFallbackSegments } from "@/components/ai-elements/message-fallback.logic";
import type { MessageResponseProps } from "@/components/ai-elements/message-response";
import {
  MESSAGE_CONTENT_CLASS,
  type MessageAuthor,
  messageClassName,
} from "@/components/ai-elements/message.pending";
import { LazyPart } from "@/components/lazy-part";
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
// bundle. Splitting the renderer keeps that weight out of the
// entry chunk — the chunk only loads when an actual chat / AI-response
// surface mounts.
const loadMessageResponse = loadOnce(async () => {
  const m = await import("@/components/ai-elements/message-response");
  return { default: m.MessageResponseImpl };
});

const RetryMessage = ({
  retry,
  children,
}: {
  retry: () => void;
  children: ReactElement;
}) => {
  useMountEffect(() => {
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
    };
  });
  return children;
};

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
    {messageFallbackSegments(source).map((segment) =>
      segment.type === "reference" ? (
        <MarkdownReferenceChip
          href={segment.href}
          interactive={false}
          key={segment.key}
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
}: MessageResponseSourceProps) => {
  const text = (
    <MessageResponseFallback
      className={props.className}
      source={fallbackSource ?? children}
    />
  );
  return (
    <LazyPart
      load={loadMessageResponse}
      props={{ ...props, children }}
      pending={text}
      failure={(retry) => <RetryMessage retry={retry}>{text}</RetryMessage>}
    />
  );
};
