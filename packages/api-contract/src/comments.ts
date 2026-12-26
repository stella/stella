/** The longest a comment on a task or list item may be, in UTF-16 units. */
export const COMMENT_BODY_MAX_LENGTH = 10_000;

/** A person a comment names: the range of their written `@Name` in its body,
 *  in UTF-16 units. */
export type CommentMention<TUserId extends string = string> = {
  userId: TUserId;
  start: number;
  end: number;
};

export type CommentContent<TUserId extends string = string> = {
  body: string;
  mentions: readonly CommentMention<TUserId>[];
};

/** A comment as it is read and written: words, and people among them. */
export type CommentPart<TUserId extends string = string> =
  | { type: "text"; text: string }
  | { type: "person"; userId: TUserId; name: string };

/** A part of a written comment, with where it starts in the body. */
type WrittenCommentPart<TUserId extends string> = CommentPart<TUserId> & {
  start: number;
};

export const commentParts = <TUserId extends string>({
  body,
  mentions,
}: CommentContent<TUserId>): WrittenCommentPart<TUserId>[] => {
  const parts: WrittenCommentPart<TUserId>[] = [];
  let read = 0;
  for (const { end, start, userId } of [...mentions].sort(
    (left, right) => left.start - right.start,
  )) {
    if (start > read) {
      parts.push({ type: "text", start: read, text: body.slice(read, start) });
    }
    parts.push({
      type: "person",
      start,
      userId,
      name: body.slice(start + 1, end),
    });
    read = end;
  }
  if (read < body.length) {
    parts.push({ type: "text", start: read, text: body.slice(read) });
  }
  return parts;
};

/** The parts as they are stored, without blank space around the whole. */
export const commentContent = <TUserId extends string>(
  parts: readonly CommentPart<TUserId>[],
): CommentContent<TUserId> => {
  let written = "";
  const mentions: CommentMention<TUserId>[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      written += part.text;
      continue;
    }
    const start = written.length;
    // A stored name may end in a space, which the trim below would cut.
    written += `@${part.name.trim()}`;
    mentions.push({ userId: part.userId, start, end: written.length });
  }
  const lead = written.length - written.trimStart().length;
  return {
    body: written.trim(),
    mentions: mentions.map(({ end, start, userId }) => ({
      userId,
      start: start - lead,
      end: end - lead,
    })),
  };
};
