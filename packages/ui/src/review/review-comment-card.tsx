import type { CSSProperties, ReactNode } from "react";

import { Temporal } from "temporal-polyfill/full";

import { BidiText } from "../components/bidi-text";
import { Button } from "../components/button";
import { TruncatedText } from "../components/truncated-text";
import { CheckIcon, PencilIcon, RotateCcwIcon, Trash2Icon } from "../icons";
import { cn } from "../lib/utils";
import { ReviewAuthorAvatar } from "./review-author-avatar";

export type ReviewCommentAuthor = {
  name: string | null;
  image?: string | null | undefined;
  deleted?: boolean | undefined;
};

type CommentActions = {
  onToggleResolved?: (() => void) | undefined;
  resolveLabel?: string | undefined;
  reopenLabel?: string | undefined;
  onEdit?: (() => void) | undefined;
  editLabel?: string | undefined;
  canDelete?: boolean | undefined;
  onDelete?: (() => void) | undefined;
  deleteLabel?: string | undefined;
  resolved?: boolean | undefined;
};

type ReviewCommentCardProps = CommentActions & {
  author: ReviewCommentAuthor;
  /** Machine-readable instant for `<time>`; ISO string or Date. */
  timestamp: string | Date;
  /** The same instant, already formatted by the host's locale formatter. */
  formattedTime: string;
  body: ReactNode;
  /** The text the comment was written against, when it is worth echoing. */
  anchorText?: string | undefined;
  /** The comment is anchored to text the document has since moved past. */
  isStale?: boolean | undefined;
  staleLabel?: string | undefined;
  className?: string;
};

/** One comment on a reviewed surface: who wrote it, when, what it says, what
 *  it points at, and the two things a reader can do to it. */
export const ReviewCommentCard = ({
  author,
  timestamp,
  formattedTime,
  body,
  anchorText,
  isStale = false,
  staleLabel,
  resolved = false,
  onToggleResolved,
  resolveLabel,
  reopenLabel,
  onEdit,
  editLabel,
  canDelete = false,
  onDelete,
  deleteLabel,
  className,
}: ReviewCommentCardProps) => (
  <article
    className={cn(
      "flex items-start gap-2 px-3 py-2",
      resolved && "opacity-60",
      className,
    )}
    data-slot="review-comment-card"
  >
    <ReviewAuthorAvatar
      className="mt-0.5 size-5 shrink-0 text-[9px]"
      deleted={author.deleted}
      image={author.image}
      name={author.name}
    />
    <div className="min-w-0 flex-1">
      <p className="text-muted-foreground text-2xs flex min-w-0 items-baseline gap-1.5">
        <TruncatedText
          className="text-foreground-strong-muted font-medium"
          render={<BidiText as="span" />}
        >
          {author.name}
        </TruncatedText>
        <time
          className="shrink-0 tabular-nums"
          dateTime={toIsoInstant(timestamp)}
        >
          {formattedTime}
        </time>
      </p>
      <BidiText as="div" className="text-foreground text-xs wrap-anywhere">
        {body}
      </BidiText>
      {anchorText === undefined || anchorText === "" ? null : (
        <TruncatedText
          className="text-muted-foreground text-2xs mt-0.5 italic"
          render={<BidiText as="p" />}
        >
          {anchorText}
        </TruncatedText>
      )}
      {isStale && staleLabel !== undefined ? (
        <p className="text-muted-foreground text-2xs mt-0.5">{staleLabel}</p>
      ) : null}
    </div>
    <ReviewCommentActions
      {...{
        resolved,
        onToggleResolved,
        resolveLabel,
        reopenLabel,
        onEdit,
        editLabel,
        canDelete,
        onDelete,
        deleteLabel,
      }}
    />
  </article>
);

/** `<time dateTime>` wants a machine-readable instant. An unparseable date
 *  yields no attribute rather than throwing on `toISOString`. */
const toIsoInstant = (timestamp: string | Date): string | undefined => {
  if (typeof timestamp === "string") {
    return timestamp;
  }
  return Number.isNaN(timestamp.getTime())
    ? undefined
    : Temporal.Instant.fromEpochMilliseconds(timestamp.getTime()).toString({
        fractionalSecondDigits: 3,
      });
};

/** A note beside marked text. Hosts supply identity, metadata and permitted actions. */
export const ReviewCommentNote = ({
  identity,
  text,
  metadata,
  quote,
  children,
  onJump,
  onHover,
  presence = "normal",
  className,
  style,
}: {
  identity: ReactNode;
  text: string;
  metadata?: ReactNode;
  /** The commented passage, above what is said about it. */
  quote?: ReactNode;
  children?: ReactNode;
  onJump?: (() => void) | undefined;
  onHover?: ((hover: boolean) => void) | undefined;
  presence?: "normal" | "dimmed" | "highlighted";
  className?: string;
  style?: CSSProperties | undefined;
}) => {
  const stripe =
    presence === "dimmed"
      ? "color-mix(in srgb, var(--option-sky) 22%, transparent)"
      : "var(--option-sky)";

  return (
    <div
      className={cn("group/comment border-s-[3px] py-1 ps-2.5", className)}
      onMouseEnter={() => onHover?.(true)}
      onMouseLeave={() => onHover?.(false)}
      style={{
        ...style,
        borderInlineStartColor: stripe,
        ...(presence === "highlighted" && {
          boxShadow: "inset 2px 0 0 var(--option-sky)",
        }),
      }}
    >
      <div className="flex items-center gap-1.5">
        {identity}
        {metadata}
      </div>
      {quote}
      {onJump === undefined ? (
        <p className="text-foreground mt-0.5 text-start text-[calc(0.75rem*var(--reader-text-scale))] leading-snug">
          <bdi>{text}</bdi>
        </p>
      ) : (
        <Button
          className="mt-0.5 block w-full"
          onClick={onJump}
          variant="plain"
        >
          <span className="text-foreground block text-[calc(0.75rem*var(--reader-text-scale))] leading-snug hover:underline">
            <bdi>{text}</bdi>
          </span>
        </Button>
      )}
      {children}
    </div>
  );
};

export const ReviewCommentActions = ({
  resolved,
  onToggleResolved,
  resolveLabel,
  reopenLabel,
  onEdit,
  editLabel,
  canDelete,
  onDelete,
  deleteLabel,
}: CommentActions) => (
  <div className="flex shrink-0 items-center gap-0.5">
    {onToggleResolved === undefined ? null : (
      <Button
        aria-label={resolved ? reopenLabel : resolveLabel}
        onClick={onToggleResolved}
        size="icon-xs"
        variant="ghost"
      >
        {resolved ? <RotateCcwIcon /> : <CheckIcon />}
      </Button>
    )}
    {onEdit === undefined ? null : (
      <Button
        aria-label={editLabel}
        onClick={onEdit}
        size="icon-xs"
        variant="ghost"
      >
        <PencilIcon />
      </Button>
    )}
    {canDelete && onDelete !== undefined ? (
      <Button
        aria-label={deleteLabel}
        onClick={onDelete}
        size="icon-xs"
        variant="ghost"
      >
        <Trash2Icon />
      </Button>
    ) : null}
  </div>
);
