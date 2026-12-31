import { cn } from "@stll/ui/utils";

import { PERSON_MENTION_AVATAR_BOX_CLASS } from "@/components/person-mention-label.pending";
import { UserIdentity } from "@/components/user-avatar";
import type { PersonMention } from "@/lib/types";

type PersonMentionLabelProps = {
  mention: PersonMention;
  className?: string;
  avatarClassName?: string;
};

export const PersonMentionLabel = ({
  mention,
  className,
  avatarClassName,
}: PersonMentionLabelProps) => {
  const isDeleted =
    mention.deletedAt !== null && mention.deletedAt !== undefined;

  return (
    <UserIdentity
      as="span"
      avatarClassName={cn(
        avatarClassName ?? [
          PERSON_MENTION_AVATAR_BOX_CLASS,
          "text-(length:--avatar-initials-xs)",
        ],
      )}
      deleted={isDeleted}
      image={mention.image}
      name={mention.name}
      nameClassName="text-inherit font-normal"
      {...(className === undefined ? {} : { className: cn(className) })}
    />
  );
};
