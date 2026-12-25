import type {
  CommentContent,
  CommentMention,
} from "@stll/api-contract/comments";
import { commentContent, commentParts } from "@stll/api-contract/comments";

/** The `@` being typed at the caret, with what follows it so far. */
const QUERY_AT_CARET = /(?:^|\s)@(?<query>[^\s@]*)$/u;

export type PersonQuery = { start: number; query: string };

/** What the person is looking for with `@`, or null when they are not. */
export const personQuery = (
  { body, mentions }: CommentContent,
  caret: number,
): PersonQuery | null => {
  const query = QUERY_AT_CARET.exec(body.slice(0, caret))?.groups?.["query"];
  if (query === undefined) {
    return null;
  }
  const start = caret - query.length - 1;
  return mentions.some((mention) => mention.start === start)
    ? null
    : { start, query };
};

/** How many characters two texts share from their start. */
const sharedStart = (left: string, right: string) => {
  const max = Math.min(left.length, right.length);
  let length = 0;
  while (length < max && left[length] === right[length]) {
    length += 1;
  }
  return length;
};

/** How many characters two texts share at their end, `max` at most. */
const sharedEnd = (left: string, right: string, max: number) => {
  let length = 0;
  while (length < max && left.at(-1 - length) === right.at(-1 - length)) {
    length += 1;
  }
  return length;
};

/**
 * The draft after its text became `body`: the field reports only the whole
 * text, so the change is what differs. `caret` is where the change left the
 * selection: what follows it was there before, which tells two equal names
 * apart.
 * Mentions after the change move with their words; one it touched is plain
 * text from then on.
 */
export const withBody = (
  draft: CommentContent,
  body: string,
  caret: number | undefined,
): CommentContent => {
  const shorter = Math.min(draft.body.length, body.length);
  const after = caret === undefined ? "" : body.slice(caret);
  // A change made elsewhere is found by the difference alone.
  const atCaret = after.length <= shorter && draft.body.endsWith(after);
  const start = Math.min(
    sharedStart(draft.body, body),
    atCaret ? shorter - after.length : shorter,
  );
  const kept = sharedEnd(draft.body, body, shorter - start);
  const end = draft.body.length - kept;
  const moved = body.length - draft.body.length;
  return {
    body,
    mentions: draft.mentions.flatMap((mention): CommentMention[] => {
      if (mention.end <= start) {
        return [mention];
      }
      return mention.start >= end
        ? [
            {
              ...mention,
              start: mention.start + moved,
              end: mention.end + moved,
            },
          ]
        : [];
    }),
  };
};

/** The draft with the `@…` being typed replaced by the person, and the caret
 *  after them. */
export const withPerson = (
  draft: CommentContent,
  { start, query }: PersonQuery,
  person: { userId: string; name: string },
): { draft: CommentContent; caret: number } => {
  const written = `@${person.name.trim()}`;
  const rest = draft.body.slice(start + 1 + query.length);
  const typed = withBody(
    draft,
    `${draft.body.slice(0, start)}${written} ${rest}`,
    start + written.length + 1,
  );
  const end = start + written.length;
  return {
    draft: {
      body: typed.body,
      mentions: [...typed.mentions, { userId: person.userId, start, end }],
    },
    caret: end + 1,
  };
};

/** The draft as it is stored. */
export const settledDraft = (draft: CommentContent): CommentContent =>
  commentContent(commentParts(draft));
