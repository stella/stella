import type { CommentContent } from "./comments";

/** A person a document's comment names, and the plain `@Name` it holds. */
export type NamedPerson = { userId: string; label: string };

/** The people named by the draft that was sent as `text`, each once. */
export const peopleNamedIn = (
  drafts: Iterable<CommentContent>,
  text: string,
): NamedPerson[] => {
  const named = new Map<string, string>();
  for (const { body, mentions } of drafts) {
    if (body.trim() === text.trim()) {
      for (const { end, start, userId } of mentions) {
        named.set(userId, body.slice(start, end));
      }
    }
  }
  return [...named].map(([userId, label]) => ({ userId, label }));
};

type WrittenComment = {
  id: number;
  parentId?: number | undefined;
  content: readonly { paraId?: string | undefined }[];
};

type CommentAnchor = {
  commentId: number;
  blockId: string | null;
  quote: string;
};

type OpenDocumentComments = {
  /** Absent in a document that has none. */
  comments: readonly WrittenComment[] | undefined;
  anchors: readonly CommentAnchor[];
};

export type CommentPlace =
  | { type: "gone" }
  /** In the document, though the text it stood at is not. */
  | { type: "unanchored" }
  | { type: "text"; blockId: string; quote: string };

/**
 * Where an open document shows the comment a notification points at. A reply
 * stands where its thread does.
 */
export const placeOfComment = (
  { anchors, comments }: OpenDocumentComments,
  paraId: string,
): CommentPlace => {
  const comment = comments?.find(({ content }) =>
    content.some((paragraph) => paragraph.paraId === paraId),
  );
  if (comment === undefined) {
    return { type: "gone" };
  }
  const threadId = comment.parentId ?? comment.id;
  const anchor = anchors.find(({ commentId }) => commentId === threadId);
  return anchor === undefined || anchor.blockId === null
    ? { type: "unanchored" }
    : { type: "text", blockId: anchor.blockId, quote: anchor.quote };
};
