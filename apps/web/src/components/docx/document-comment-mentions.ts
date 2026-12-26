import { createContext, use, useRef } from "react";
import type { RefObject } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { CommentContent } from "@stll/api-contract/comments";
import { peopleNamedIn } from "@stll/api-contract/document-comment";
import type { NamedPerson } from "@stll/api-contract/document-comment";
import { useLatestCallback } from "@stll/ui/effects";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";

/** What a document is being edited in: a person's own draft or a shared one. */
export type DocumentCommentHolder =
  { type: "session"; sessionId: string } | { type: "room"; roomId: string };

/** What is written in each of the document's composers: a new comment's and a
 *  reply's can be open at once. */
type CommentDrafts = Map<"comment" | "reply", CommentContent>;

type OpenDocumentComments = {
  workspaceId: string;
  draftsRef: RefObject<CommentDrafts>;
};

/** The document whose comments are being written; the composer sits deep in
 *  the editor, which passes it nothing of the host's. */
export const DocumentCommentContext =
  createContext<OpenDocumentComments | null>(null);

export const useDocumentComment = () =>
  use(DocumentCommentContext) ??
  panic("A document's comment was written outside its editor");

type UseDocumentCommentMentionsOptions = {
  holder: DocumentCommentHolder | null;
  workspaceId: string;
};

type CommentNames = {
  commentId: number;
  holder: DocumentCommentHolder;
  mentions: NamedPerson[];
};

const wireHolder = (holder: DocumentCommentHolder) => {
  switch (holder.type) {
    case "session":
      return {
        type: holder.type,
        sessionId: toSafeId<"desktopEditSession">(holder.sessionId),
      };
    case "room":
      return {
        type: holder.type,
        roomId: toSafeId<"folioCollabRoom">(holder.roomId),
      };
    default:
      holder satisfies never;
      return panic("Unhandled holder of a document's comments");
  }
};

/**
 * Sends whom a comment names once the editor has taken the comment. The server
 * keeps them with the draft and tells them when a saved version holds the
 * comment, so nothing here waits for the save.
 */
export const useDocumentCommentMentions = ({
  holder,
  workspaceId,
}: UseDocumentCommentMentionsOptions) => {
  const t = useTranslations();
  const draftsRef = useRef<CommentDrafts>(new Map());

  const send = async (names: CommentNames) => {
    const document = api.entities({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });
    const sent = await Result.tryPromise(
      async () =>
        await invokeAppOnlyWrite("entities.comment-mentions.create", async () =>
          unwrapApiResponse(
            await document["comment-mentions"].post({
              commentId: names.commentId,
              holder: wireHolder(names.holder),
              mentions: names.mentions.map(({ label, userId }) => ({
                label,
                userId: toSafeId<"user">(userId),
              })),
            }),
          ),
        ),
    );
    if (Result.isError(sent)) {
      notifyUserError(sent.error, t("folio.comments.mentionsNotSent"), {
        action: {
          label: t("common.retry"),
          onClick: () => detached(send(names), "docx.comment-mentions-retry"),
        },
      });
    }
  };

  const onCommentSubmitted = useLatestCallback(
    ({ commentId, text }: { commentId: number; text: string }) => {
      const mentions = peopleNamedIn(draftsRef.current.values(), text);
      if (mentions.length === 0) {
        return;
      }
      if (holder === null) {
        panic("A comment was written in a document nobody is editing");
      }
      detached(send({ commentId, holder, mentions }), "docx.comment-mentions");
    },
  );

  return { context: { draftsRef, workspaceId }, onCommentSubmitted };
};
