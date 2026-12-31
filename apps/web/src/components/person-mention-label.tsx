import { cn } from "@stll/ui/utils";

import { UserIdentity } from "@/components/user-avatar";
import type { PersonMention } from "@/lib/types";

/** `xs` keeps to one `text-xs` line, for a row's second line. */
const PERSON_MENTION_SIZE_CLASS = {
  sm: {
    avatar: "size-5 shrink-0 text-(length:--avatar-initials-xs)",
    name: "text-inherit font-normal",
  },
  xs: {
    avatar: "size-4 shrink-0 text-(length:--avatar-initials-2xs)",
    name: "text-xs text-inherit font-normal",
  },
} as const;

type PersonMentionLabelProps = {
  mention: PersonMention;
  size?: keyof typeof PERSON_MENTION_SIZE_CLASS;
  className?: string;
  avatarClassName?: string;
};

export const PersonMentionLabel = ({
  mention,
  size = "sm",
  className,
  avatarClassName = PERSON_MENTION_SIZE_CLASS[size].avatar,
}: PersonMentionLabelProps) => {
  const isDeleted =
    mention.deletedAt !== null && mention.deletedAt !== undefined;

  return (
    <UserIdentity
      as="span"
      avatarClassName={avatarClassName}
      deleted={isDeleted}
      image={mention.image}
      name={mention.name}
      nameClassName={cn(PERSON_MENTION_SIZE_CLASS[size].name)}
      {...(className === undefined ? {} : { className: cn(className) })}
    />
  );
};
