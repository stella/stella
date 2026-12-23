/**
 * What a colleague may do in a chat thread its owner shared. `view` reads the
 * thread live and continues in a private copy. `cowork` also sends messages
 * into it; each of their messages runs as them (their permissions, matters,
 * tool approvals and usage), never as the owner. A person covered by more
 * than one share of a thread (named and matter-wide) holds the stronger role.
 * Listed weakest first.
 */
export const CHAT_THREAD_PARTICIPANT_ROLES = ["view", "cowork"] as const;
export type ChatThreadParticipantRole =
  (typeof CHAT_THREAD_PARTICIPANT_ROLES)[number];

export const CHAT_THREAD_PARTICIPANT_ROLE = {
  view: "view",
  cowork: "cowork",
} as const satisfies Record<
  ChatThreadParticipantRole,
  ChatThreadParticipantRole
>;

/**
 * What a turn of a thread may draw on beyond the thread and its matters.
 * `private`: the thread is shared with no one, so a turn reads its sender's
 * personal context (personal memory, browser sign-ins and site notes,
 * personal connectors). `shared`: the thread is shared with someone, so no
 * turn reads anyone's personal context, the owner's included, and nothing in
 * it becomes personal memory.
 */
export const CHAT_THREAD_CONTEXT_MODE = {
  private: "private",
  shared: "shared",
} as const;
export type ChatThreadContextMode =
  (typeof CHAT_THREAD_CONTEXT_MODE)[keyof typeof CHAT_THREAD_CONTEXT_MODE];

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
  /**
   * The caller reads the thread but may not send into it: their share is
   * `view`. Continue in a private copy, or ask the owner for `cowork`.
   */
  viewOnly: "chat_share_view_only",
  /**
   * The thread runs on its owner's computer, so it can be shared to `view`
   * only. Run it in the cloud first.
   */
  coworkUnavailableForLocalRun: "chat_share_cowork_unavailable_for_local_run",
  /**
   * The thread is shared to `cowork`, so it cannot run on a member's
   * computer. Change those shares to `view` first, or continue in a private
   * copy.
   */
  localRunUnavailableWhileCoworking:
    "chat_share_local_run_unavailable_while_coworking",
  /**
   * The turn would bring a matter into a shared thread that someone it is
   * shared with cannot open. The refusal names the matters in `matters` (id
   * and name). Remove the people who cannot open them from the thread (or
   * end its matter share), or continue in a private copy.
   */
  scopeLocked: "chat_share_scope_locked",
  /**
   * The chat is shared with no one yet and an answer is still running in it
   * with the owner's personal context; share it once that answer ends.
   */
  turnRunning: "chat_share_turn_running",
  /**
   * Only the person who queued the message may change it; they or the
   * thread's owner may remove it.
   */
  notQueuedMessageSender: "chat_share_not_queued_message_sender",
  /**
   * Someone else's messages wait in the thread's queue, written after the
   * history an edit or regeneration would replace. Try again once they are
   * answered or removed (theirs to remove, or the owner's).
   */
  rewriteWhileQueued: "chat_share_rewrite_while_queued",
  /**
   * The edit or regeneration would replace more than
   * `CHAT_MESSAGE_REWRITE_REMOVED_MAX` later messages of a shared chat, which
   * it keeps. Start from a later message, or continue in a private copy.
   */
  rewriteTooLong: "chat_share_rewrite_too_long",
  /**
   * Someone else asked for this answer, so only they may edit it or restore
   * an earlier revision of it.
   */
  notTurnSender: "chat_share_not_turn_sender",
} as const;

/**
 * The most later messages one rewrite of a shared chat may replace: it keeps
 * every one, and its kept messages are read back whole.
 */
export const CHAT_MESSAGE_REWRITE_REMOVED_MAX = 100;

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
 * How a message of a shared thread was rewritten: `edit`, its text was
 * replaced and sent again; `regenerate`, it was answered again. Either way
 * the answers that followed it were replaced.
 */
export const CHAT_MESSAGE_REWRITE_KIND = {
  edit: "edit",
  regenerate: "regenerate",
} as const;

export const CHAT_MESSAGE_REWRITE_KINDS = [
  CHAT_MESSAGE_REWRITE_KIND.edit,
  CHAT_MESSAGE_REWRITE_KIND.regenerate,
] as const;

export type ChatMessageRewriteKind =
  (typeof CHAT_MESSAGE_REWRITE_KINDS)[number];

/**
 * The latest rewrite of a message in a shared thread: who rewrote it (the
 * server records the person who sent the rewrite, never a value from a
 * request) and when. The message keeps its author. What it said before, and
 * the answers it had, are read with
 * `GET .../messages/:messageId/rewrites/:rewriteId`, which also names the
 * rewrite before it (`previousRewriteId`).
 */
export type ChatMessageRewriteMark = {
  rewriteId: string;
  kind: ChatMessageRewriteKind;
  /** Null once the editor's account is deleted. */
  editor: ChatThreadPerson | null;
  editedAt: string;
};

/**
 * The latest edit of a message's text in a shared thread: who changed the
 * text it shows now, and when, whoever asked for an answer to it since. Its
 * rewrite is read like any other (`ChatMessageRewriteMark`).
 */
export type ChatMessageEditMark = {
  rewriteId: string;
  /** Null once the editor's account is deleted. */
  editor: ChatThreadPerson | null;
  editedAt: string;
};

/**
 * Who wrote a page of a thread; whether the thread is shared now is its
 * access's to say. A page is its `owner`'s when they wrote all of it and no
 * one else can write to it, and names no one. A page its `members` wrote, or
 * may, names the owner and each message's author (an answer's author is who
 * asked for it), in page order, with the latest edit of the message's text
 * and its latest rewrite of either kind, each null when the thread kept
 * none; it stays the members' once every share has ended.
 */
export type ChatThreadAuthorship =
  | { type: "owner" }
  | {
      type: "members";
      owner: ChatThreadPerson;
      authors: {
        messageId: string;
        author: ChatThreadPerson;
        edit: ChatMessageEditMark | null;
        rewrite: ChatMessageRewriteMark | null;
      }[];
    };
