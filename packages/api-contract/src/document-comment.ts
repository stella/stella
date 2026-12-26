import type { CommentContent } from "./comments";

type NamedAuthor = {
  name?: string | null | undefined;
  preferredName?: string | null | undefined;
};

/** The name a person's comments and tracked changes carry in a document. */
export const documentAuthorName = ({
  name,
  preferredName,
}: NamedAuthor): string => preferredName?.trim() || name?.trim() || "";

/** Whether a stored comment writes this `@Name`, and not a longer one. */
export const writesLabel = (text: string, label: string): boolean => {
  for (
    let at = text.indexOf(label);
    at !== -1;
    at = text.indexOf(label, at + 1)
  ) {
    if (!/^[\p{L}\p{M}\p{N}]/u.test(text.slice(at + label.length))) {
      return true;
    }
  }
  return false;
};

/**
 * Takes the people named by the draft that was sent as `text`, each once. The
 * draft goes with its comment, so a later one of the same words names only
 * whom its own author picked.
 */
export const takePeopleNamed = <Composer>(
  drafts: Map<Composer, CommentContent>,
  text: string,
): string[] => {
  const named = new Set<string>();
  for (const [composer, { body, mentions }] of drafts) {
    if (body.trim() === text.trim()) {
      drafts.delete(composer);
      for (const { userId } of mentions) {
        named.add(userId);
      }
    }
  }
  return [...named];
};

type WrittenComment = {
  id: number;
  parentId?: number | undefined;
  date?: string | undefined;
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
 * A comment as one string, for a link and for comparing two files: its
 * `w14:paraId`, which a later comment can take over, and when it was written.
 */
export const documentCommentKey = ({
  date,
  paraId,
}: {
  date?: string | null | undefined;
  paraId: string;
}): string => (date ? `${paraId}@${date}` : paraId);

/**
 * Where an open document shows the comment a notification points at. A reply
 * stands where its thread does.
 */
export const placeOfComment = (
  { anchors, comments }: OpenDocumentComments,
  commentKey: string,
): CommentPlace => {
  const comment = comments?.find(({ content, date }) =>
    content.some(
      ({ paraId }) =>
        paraId !== undefined &&
        documentCommentKey({ date, paraId }) === commentKey,
    ),
  );
  if (comment === undefined) {
    return { type: "gone" };
  }
  const threadId = comment.parentId ?? comment.id;
  const anchor = anchors.find(({ commentId }) => commentId === threadId);
  return anchor?.blockId
    ? { type: "text", blockId: anchor.blockId, quote: anchor.quote }
    : { type: "unanchored" };
};
