import { useTranslations } from "use-intl";

import { threadPersonName } from "@stll/api-contract/chat-thread-seat";
import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";
import { ActionRowMeta } from "@stll/ui/action-row";
import { cn } from "@stll/ui/utils";

import { UserIdentity } from "@/components/user-avatar";

/**
 * Who sent a member's message in a shared thread, above the message: their
 * face and name, or the former-member face once they left the organization.
 * Nothing for a message the page names no one for (a private thread).
 */
export const ChatMessageSender = ({
  person,
  className,
}: {
  person: ChatThreadPerson | null;
  className?: string | undefined;
}) => {
  const t = useTranslations();
  if (person === null) {
    return null;
  }
  const name = threadPersonName(person);
  return (
    <span className={cn("flex", className)} data-chat-message-sender="">
      <UserIdentity
        as="span"
        avatarClassName="size-5 shrink-0"
        className="text-muted-foreground"
        deleted={name === null}
        image={person.type === "member" ? person.image : null}
        name={name ?? t("avt.history.formerMember")}
        nameClassName="text-xs"
      />
    </span>
  );
};

/**
 * Whom an answer in a shared thread answered, quietly, beside its metadata.
 * Nothing for an answer in a private thread.
 */
export const ChatAnswerAttribution = ({
  attribution,
}: {
  /** Whom the answer answers, and whether it answers their edit. */
  attribution: { person: ChatThreadPerson; ofEdit: boolean } | null;
}) => {
  const t = useTranslations();
  if (attribution === null) {
    return null;
  }
  const name =
    threadPersonName(attribution.person) ?? t("avt.history.formerMember");
  return (
    <ActionRowMeta data-chat-answer-attribution="">
      {attribution.ofEdit
        ? t("chat.share.answeringEdit", { name })
        : t("chat.share.answering", { name })}
    </ActionRowMeta>
  );
};
