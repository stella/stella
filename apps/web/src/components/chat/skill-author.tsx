import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { cn } from "@stll/ui/utils";

import type { SkillLastChange } from "@/components/chat-editor-slash-items";
import { StellaMark } from "@/components/stella-mark";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { getDisplayName } from "@/lib/get-display-name";
import { formatRelativeTime } from "@/lib/relative-time";

type ResolvedSkillAuthor =
  | {
      image: string | null;
      label: string;
      name: string;
      type: "member";
    }
  | {
      label: string;
      type: "stella";
    };

const useResolvedSkillAuthor = (
  author: SkillLastChange,
): ResolvedSkillAuthor | null => {
  const t = useTranslations();
  switch (author.type) {
    case "member": {
      const name = getDisplayName(author.user.name) ?? t("common.unknownUser");
      return {
        image: author.user.image,
        label: t("chat.landing.skillEditedBy", {
          name,
          time: formatRelativeTime(author.at),
        }),
        name,
        type: "member",
      };
    }
    case "stella":
      return {
        label: t("catalogue.firstParty"),
        type: "stella",
      };
    case "unknown":
      return null;
    default: {
      author satisfies never;
      return panic(`Unhandled skill author: ${String(author)}`);
    }
  }
};

type SkillAuthorAvatarSize = "sm" | "md";

const AVATAR_SIZE_CLASS = {
  sm: "size-5",
  md: "size-6",
} as const satisfies Record<SkillAuthorAvatarSize, string>;

const STELLA_MARK_SIZE_CLASS = {
  sm: "size-3",
  md: "size-3.5",
} as const satisfies Record<SkillAuthorAvatarSize, string>;

const SkillAuthorMark = ({
  author,
  size,
}: {
  author: ResolvedSkillAuthor;
  size: SkillAuthorAvatarSize;
}) => {
  switch (author.type) {
    case "member":
      return (
        <UserIdentityAvatar
          className={cn(AVATAR_SIZE_CLASS[size], "shrink-0")}
          image={author.image}
          name={author.name}
        />
      );
    case "stella":
      return (
        <span
          className={cn(
            "bg-muted text-foreground flex shrink-0 items-center justify-center rounded-full",
            AVATAR_SIZE_CLASS[size],
          )}
        >
          <StellaMark className={cn(STELLA_MARK_SIZE_CLASS[size])} />
        </span>
      );
    default: {
      author satisfies never;
      return panic(`Unhandled resolved skill author: ${String(author)}`);
    }
  }
};

/**
 * Compact skill-author avatar for list rows, exposing the author label to
 * screen readers without adding a tooltip or repeating initials. Renders
 * nothing when the author is unknown.
 */
export const SkillAuthorAvatar = ({ author }: { author: SkillLastChange }) => {
  const resolved = useResolvedSkillAuthor(author);
  if (resolved === null) {
    return null;
  }
  return (
    <span className="inline-flex shrink-0" data-slot="skill-author-avatar">
      <span aria-hidden="true" className="inline-flex">
        <SkillAuthorMark author={resolved} size="md" />
      </span>
      <span className="sr-only">{resolved.label}</span>
    </span>
  );
};

/**
 * Inline skill-author attribution (avatar and label) for cards and footers.
 * Renders nothing when the author is unknown.
 */
export const SkillAuthorByline = ({ author }: { author: SkillLastChange }) => {
  const resolved = useResolvedSkillAuthor(author);
  if (resolved === null) {
    return null;
  }
  return (
    <span
      className="flex min-w-0 items-center gap-1.5"
      data-slot="skill-author-byline"
    >
      <span aria-hidden="true" className="inline-flex shrink-0">
        <SkillAuthorMark author={resolved} size="sm" />
      </span>
      <BidiText
        as="span"
        className="min-w-0 leading-snug text-pretty wrap-anywhere"
      >
        {resolved.label}
      </BidiText>
    </span>
  );
};
