import { InlineSkeleton, Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

/** The picture before a person's name, there and while it loads. */
export const PERSON_MENTION_AVATAR_BOX_CLASS = "size-5 shrink-0";

/** A `PersonMentionLabel` before the person is known. */
export const PersonMentionLabelPending = () => (
  <span aria-hidden="true" className="flex min-w-0 items-center gap-2">
    <Skeleton className={cn(PERSON_MENTION_AVATAR_BOX_CLASS, "rounded-full")} />
    <InlineSkeleton className="h-3 w-28 max-w-full" />
  </span>
);
