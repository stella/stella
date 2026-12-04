import { useTranslations } from "use-intl";

import type { ChatThreadPerson } from "@stll/api-contract/chat-thread-shares";

import { UserIdentityAvatar } from "@/components/user-avatar";
import { threadPersonName } from "@/features/chat/thread-shares/thread-share-reader.logic";

/** A person a shared thread names, as an avatar: their face, or a former member's. */
export const ChatThreadPersonAvatar = ({
  person,
  className,
}: {
  person: ChatThreadPerson;
  className?: string | undefined;
}) =>
  person.type === "member" ? (
    <UserIdentityAvatar
      className={className}
      image={person.image}
      name={person.name}
    />
  ) : (
    <UserIdentityAvatar className={className} deleted />
  );

/**
 * The owner's face on a compact row of a chat shared with the reader, with
 * "Shared by …" read aloud: the chat switcher's mark for what the chat list
 * spells out.
 */
export const ChatThreadSharedOwnerMark = ({
  owner,
}: {
  owner: ChatThreadPerson;
}) => {
  const t = useTranslations();
  const name = threadPersonName(owner);
  return (
    <>
      <ChatThreadPersonAvatar className="size-4 shrink-0" person={owner} />
      <span className="sr-only">
        {name === null
          ? t("chat.share.sharedByFormerMember")
          : t("chat.share.sharedBy", { name })}
      </span>
    </>
  );
};
