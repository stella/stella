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

/** The comments of a chat by where they stand, each in the order written. */
export type ThreadCommentPlaces<Comment> = {
  /** On a message of the chat, by its id. */
  onMessage: ReadonlyMap<string, readonly Comment[]>;
  /** On a message since replaced: by the last one kept before it. */
  afterMessage: ReadonlyMap<string, readonly Comment[]>;
  /** The same, where nothing kept says where the conversation was cut. */
  atEnd: readonly Comment[];
};

type PlacedComment = {
  afterMessageId: string | null;
  messageId: string | null;
};

type LoadedThread = { hasOlder: boolean; messageIds: readonly string[] };

/** A comment after a message further up waits until that page is loaded. */
export const threadCommentPlaces = <Comment extends PlacedComment>(
  comments: readonly Comment[],
  { hasOlder, messageIds }: LoadedThread,
): ThreadCommentPlaces<Comment> => {
  const loaded = new Set(messageIds);
  const onMessage = new Map<string, Comment[]>();
  const afterMessage = new Map<string, Comment[]>();
  const atEnd: Comment[] = [];
  const put = (
    places: Map<string, Comment[]>,
    messageId: string,
    comment: Comment,
  ) => {
    const there = places.get(messageId);
    if (there === undefined) {
      places.set(messageId, [comment]);
    } else {
      there.push(comment);
    }
  };
  for (const comment of comments) {
    const { afterMessageId, messageId } = comment;
    if (messageId !== null) {
      put(onMessage, messageId, comment);
    } else if (afterMessageId !== null && loaded.has(afterMessageId)) {
      put(afterMessage, afterMessageId, comment);
    } else if (afterMessageId === null || !hasOlder) {
      atEnd.push(comment);
    }
  }
  return { onMessage, afterMessage, atEnd };
};

/** Whom sending `content` also shares the chat with: those it names who
 *  cannot open the chat yet, each once. */
export const sharedByComment = (
  content: CommentContent,
  readerIds: ReadonlySet<string>,
): { names: string[]; userIds: string[] } => {
  const named = new Map<string, string>();
  for (const part of commentParts(content)) {
    if (part.type === "person" && !readerIds.has(part.userId)) {
      named.set(part.userId, part.name);
    }
  }
  return { names: [...named.values()], userIds: [...named.keys()] };
};
