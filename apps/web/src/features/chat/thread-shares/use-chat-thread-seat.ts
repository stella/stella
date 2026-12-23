import type { ReactElement } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  canSendInThread,
  type ChatThreadReaderAccess,
  type ChatThreadSeat,
  isThreadShared,
  messageAuthors,
  threadSeatOf,
  viewerActsOnTurn,
} from "@stll/api-contract/chat-thread-seat";
import type {
  ChatThreadAccess,
  ChatThreadAuthorship,
} from "@stll/api-contract/chat-thread-shares";

import type { ChatThreadViewer } from "@/components/chat/chat-thread-messages";
import { queueSenderOf } from "@/features/chat/thread-shares/thread-cowork.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";

/**
 * The thread page's one split by seat. Each slot takes the control of the
 * seats it belongs to and nothing for the others, so a control no seat may
 * use is absent rather than disabled:
 * - `ownerOnly`: the thread's settings (sharing, model and run target, moving
 *   it, its recap, rewriting its history);
 * - `writerOnly`: what sends into it (composer, queue, follow-ups, files),
 *   for its owner and its co-workers;
 * - `viewOnly`: what stands in for those for a viewer.
 */
export type ChatThreadSeatView = {
  seat: ChatThreadSeat;
  ownerOnly: <T>(value: T) => T | undefined;
  writerOnly: <T>(value: T) => T | undefined;
  viewOnly: (
    view: (access: ChatThreadReaderAccess) => ReactElement,
  ) => ReactElement | null;
  /** For a viewer or a co-worker: what says whose chat it is and their role. */
  participantOnly: (
    view: (access: ChatThreadReaderAccess) => ReactElement,
  ) => ReactElement | null;
  /** A viewer's transcript, which no card waits on. */
  readOnly: boolean;
  /** Whether the member may answer what the turn of an answer asks. */
  actsOnTurnOf: (messageId: string) => boolean;
  /**
   * Who looks at a thread that is shared or whose loaded pages others wrote,
   * for what is theirs in it; undefined where it is the member's alone.
   */
  viewerOf: (loaded: ChatThreadAuthorship) => ChatThreadViewer | undefined;
  /** Whether the thread is shared now, so no answer draws on personal context. */
  shared: boolean;
  /** A co-worker's own name, which their messages go in as; null otherwise. */
  sendsAs: string | null;
  /**
   * The composer's placeholder for a co-worker, who has no "/" menu (its
   * skills are the owner's); the default one for everyone else.
   */
  composerPlaceholder: string | undefined;
};

export const useChatThreadSeat = ({
  access,
  authorship,
}: {
  access: ChatThreadAccess;
  authorship: ChatThreadAuthorship;
}): ChatThreadSeatView => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const seat = threadSeatOf(access);
  const shared = isThreadShared(access);
  const othersWrote = (loaded: ChatThreadAuthorship) =>
    loaded.type === "members";
  // A shared thread's queue names each sender by id; the organization's
  // member list, already read across the app, gives their face.
  // Until it loads, or when it cannot be read, a sender shows as a face
  // with no name; the queue itself stays usable.
  const membersView = queryView(
    useQuery({
      ...organizationOptions(user.activeOrganizationId),
      enabled: shared || othersWrote(authorship),
    }),
  );
  const members = membersView.type === "items" ? membersView.items.members : [];
  const writes = canSendInThread(seat);
  const actsOnTurnOf = (messageId: string) =>
    viewerActsOnTurn({
      authorOf: messageAuthors(authorship)({
        id: messageId,
        role: "assistant",
      }),
      viewerUserId: user.id,
    });
  return {
    seat,
    ownerOnly: (value) => (seat.type === "owner" ? value : undefined),
    writerOnly: (value) => (writes ? value : undefined),
    viewOnly: (view) => (seat.type === "view" ? view(seat.access) : null),
    participantOnly: (view) =>
      seat.type === "owner" ? null : view(seat.access),
    readOnly: seat.type === "view",
    actsOnTurnOf,
    viewerOf: (loaded) =>
      shared || othersWrote(loaded)
        ? {
            userId: user.id,
            self: {
              type: "member",
              id: user.id,
              name: user.name ?? user.email,
              image: user.image ?? null,
            },
            seat,
            senderOf: (userId) => queueSenderOf(members, userId),
          }
        : undefined,
    shared,
    sendsAs: seat.type === "cowork" ? (user.name ?? user.email) : null,
    composerPlaceholder:
      seat.type === "cowork" ? t("chat.share.coworkPlaceholder") : undefined,
  };
};
