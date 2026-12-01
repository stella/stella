import { panic } from "better-result";

import {
  CHAT_THREAD_ACCESS_TYPE,
  type ChatThreadAccess,
} from "@stll/api-contract/chat-thread-shares";

import type { MemberOption } from "@/components/member-combobox";
import type { QueryView } from "@/lib/query-view.logic";

type OrganizationMember = {
  userId: string;
  user: { email: string; image?: string | null | undefined; name: string };
};

type ThreadShares = {
  participants: readonly { userId: string; name: string; email: string }[];
  matterShare: { workspaceId: string } | null;
};

export type ShareCandidates =
  | { type: "pending" }
  | { type: "error" }
  | { type: "empty" }
  | {
      type: "items";
      /** Every colleague but the owner, those who already have access included. */
      members: MemberOption[];
      /** Who already has access: listed so a search explains it, not choosable. */
      sharedUserIds: ReadonlySet<string>;
    };

/**
 * The colleagues the owner can share a thread with. The owner is left out;
 * people who already have access stay in the list so a search for them says
 * why they cannot be added, and the list is empty only when nobody is left.
 */
export const shareCandidates = <TError>({
  organization,
  shares,
  ownerUserId,
}: {
  organization: QueryView<{ members: OrganizationMember[] } | null, TError>;
  shares: QueryView<ThreadShares, TError>;
  ownerUserId: string;
}): ShareCandidates => {
  if (organization.type === "error" || shares.type === "error") {
    return { type: "error" };
  }
  if (organization.type === "pending" || shares.type === "pending") {
    return { type: "pending" };
  }
  let organizationMembers: OrganizationMember[];
  switch (organization.type) {
    case "empty":
      organizationMembers = [];
      break;
    case "items":
      organizationMembers =
        organization.items === null ? [] : organization.items.members;
      break;
    default:
      organization satisfies never;
      return panic("Unhandled organization query state");
  }
  const sharedUserIds = new Set(
    shares.type === "items"
      ? shares.items.participants.map(({ userId }) => userId)
      : [],
  );
  const members = organizationMembers
    .filter(({ userId }) => userId !== ownerUserId)
    .map((member) => ({
      email: member.user.email,
      image: member.user.image ?? null,
      name: member.user.name,
      userId: member.userId,
    }));
  const anyoneToAdd = members.some(({ userId }) => !sharedUserIds.has(userId));
  return anyoneToAdd
    ? { type: "items", members, sharedUserIds }
    : { type: "empty" };
};

/**
 * Whether the thread is still seen by its owner alone. The first share of
 * such a thread asks once, since everything said in it so far becomes
 * readable to the people added.
 */
export const isPrivateThread = (shares: ThreadShares): boolean =>
  shares.participants.length === 0 && shares.matterShare === null;

export type ShareAccessRow =
  | {
      type: "member";
      userId: string;
      name: string;
      email: string;
      image: string | null;
    }
  | { type: "matter"; workspaceId: string };

/**
 * Who can read the thread besides its owner, the matter-wide share first. A
 * participant's picture comes from the organization's member list when it
 * holds them; the share list itself names them only.
 */
export const shareAccessRows = (
  shares: ThreadShares,
  organizationMembers: readonly OrganizationMember[],
): ShareAccessRow[] => {
  const images = new Map(
    organizationMembers.map(({ userId, user }) => [userId, user.image ?? null]),
  );
  return [
    ...(shares.matterShare === null
      ? []
      : [
          {
            type: "matter" as const,
            workspaceId: shares.matterShare.workspaceId,
          },
        ]),
    ...shares.participants.map(({ userId, name, email }) => ({
      type: "member" as const,
      userId,
      name,
      email,
      image: images.get(userId) ?? null,
    })),
  ];
};

export const THREAD_SHARE_ENTRY = {
  /** The reader can open the share dialog: they own the thread. */
  share: "share",
  /** The reader reads someone else's thread, so they cannot share it. */
  none: "none",
} as const;

export type ThreadShareEntry =
  (typeof THREAD_SHARE_ENTRY)[keyof typeof THREAD_SHARE_ENTRY];

/**
 * The thread header's share control, from how the reader reaches the thread.
 * The one place that decides it: when thread reads say whether the owner's
 * thread is shared, this is where the header learns to show that.
 */
export const threadShareEntry = (
  access: ChatThreadAccess,
  threadExists: boolean,
): ThreadShareEntry => {
  switch (access.type) {
    case CHAT_THREAD_ACCESS_TYPE.owner:
      // A draft with no row yet has nothing to share.
      return threadExists ? THREAD_SHARE_ENTRY.share : THREAD_SHARE_ENTRY.none;
    case CHAT_THREAD_ACCESS_TYPE.participant:
      return THREAD_SHARE_ENTRY.none;
    default:
      access satisfies never;
      return panic("Unhandled chat thread access");
  }
};
