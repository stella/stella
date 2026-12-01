/**
 * What a colleague may do in a chat thread its owner shared. `view` reads the
 * thread. A person covered by more than one share of a thread (named and
 * matter-wide) gets the role `effectiveShareRole` derives from them.
 */
export const CHAT_THREAD_PARTICIPANT_ROLES = ["view"] as const;
export type ChatThreadParticipantRole =
  (typeof CHAT_THREAD_PARTICIPANT_ROLES)[number];

/**
 * Whom one share of a thread covers: one named member of the organization, or
 * everyone who can open the thread's matter (now or later; a person who loses
 * the matter loses the thread with it).
 */
export const CHAT_THREAD_SHARE_TARGETS = ["member", "matter"] as const;
export type ChatThreadShareTarget = (typeof CHAT_THREAD_SHARE_TARGETS)[number];

export const CHAT_THREAD_SHARE_TARGET = {
  member: "member",
  matter: "matter",
} as const satisfies Record<ChatThreadShareTarget, ChatThreadShareTarget>;

/** Most named colleagues one thread can be shared with. */
export const CHAT_THREAD_PARTICIPANTS_MAX = 50;

/**
 * How the caller reaches a chat thread: as its owner, or through a share
 * (the thread is "shared with me") with the role that applies.
 */
export const CHAT_THREAD_ACCESS_TYPE = {
  owner: "owner",
  participant: "participant",
} as const;

/** Whether the owner's thread is shared with anyone now. */
export const CHAT_THREAD_SHARING = {
  private: "private",
  shared: "shared",
} as const;
export type ChatThreadSharing =
  (typeof CHAT_THREAD_SHARING)[keyof typeof CHAT_THREAD_SHARING];

export type ChatThreadAccess =
  | { type: typeof CHAT_THREAD_ACCESS_TYPE.owner; sharing: ChatThreadSharing }
  | {
      type: typeof CHAT_THREAD_ACCESS_TYPE.participant;
      role: ChatThreadParticipantRole;
      /** Who owns the thread, as a member of its organization. */
      owner: ChatThreadPerson;
      /**
       * Which share the reader reaches it through: one naming them (`member`,
       * the one they can leave), else the share with its matter (`matter`).
       */
      via: ChatThreadShareTarget;
    };

/** One named colleague a thread is shared with, as its owner lists them. */
export type ChatThreadParticipant = {
  userId: string;
  name: string;
  email: string;
  role: ChatThreadParticipantRole;
  invitedByUserId: string;
  createdAt: string;
};

/** The share with everyone in the thread's matter, as its owner lists it. */
export type ChatThreadMatterShare = {
  workspaceId: string;
  role: ChatThreadParticipantRole;
  invitedByUserId: string;
  createdAt: string;
};

/** Why the API refused to share a thread, change a role, or end a share. */
export const CHAT_THREAD_SHARE_REFUSAL_CODE = {
  /** The colleague is not a member of the thread's organization. */
  inviteeNotMember: "chat_share_invitee_not_member",
  /**
   * The colleague cannot open the thread's matter or a matter whose content
   * the thread holds; give them access to those matters first. The refusal
   * names them in `matters` (id and name).
   */
  inviteeLacksMatterAccess: "chat_share_invitee_lacks_matter_access",
  /** The owner tried to share the thread with themself. */
  inviteeIsOwner: "chat_share_invitee_is_owner",
  /** The thread is already shared with this colleague. */
  alreadyParticipant: "chat_share_already_participant",
  /** The thread is shared with `CHAT_THREAD_PARTICIPANTS_MAX` colleagues already. */
  limitReached: "chat_share_limit_reached",
  /** The colleague is not a named participant of this thread. */
  notParticipant: "chat_share_not_participant",
  /** The thread belongs to no matter, so it cannot be shared with one. */
  threadHasNoMatter: "chat_share_thread_has_no_matter",
  /** The thread is not shared with its matter. */
  notSharedWithMatter: "chat_share_not_shared_with_matter",
  /**
   * The caller reads the thread only because it is shared with everyone in
   * its matter; only the owner can end that share.
   */
  matterShareCannotBeLeft: "chat_share_matter_share_cannot_be_left",
  /** Only the thread's owner may do this; a participant may only read or leave. */
  ownerOnly: "chat_share_owner_only",
} as const;

export type ChatThreadShareRefusalCode =
  (typeof CHAT_THREAD_SHARE_REFUSAL_CODE)[keyof typeof CHAT_THREAD_SHARE_REFUSAL_CODE];

/**
 * A person a shared thread names (its owner, or who wrote a message), as a
 * member of the thread's organization: `member` with their display identity,
 * or `former_member` once they left it, by id alone.
 */
export type ChatThreadPerson =
  | { type: "member"; id: string; name: string; image: string | null }
  | { type: "former_member"; id: string };

/**
 * Who wrote a page of a thread. A thread shared with no one is `private`
 * and names no one; a shared thread names its owner and each message's
 * author (an answer's author is who asked for it), in page order.
 */
export type ChatThreadAuthorship =
  | { type: "private" }
  | {
      type: "shared";
      owner: ChatThreadPerson;
      authors: { messageId: string; author: ChatThreadPerson }[];
    };
