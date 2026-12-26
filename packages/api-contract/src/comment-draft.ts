import type { CommentContent, CommentMention } from "./comments";
import { commentContent, commentParts } from "./comments";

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

/** How a comment writes the name of a person it mentions. */
export const mentionLabel = (name: string) => `@${name.trim()}`;

/** The draft with the `@…` being typed replaced by the person, and the caret
 *  after them. */
export const withPerson = (
  draft: CommentContent,
  { start, query }: PersonQuery,
  person: { userId: string; name: string },
): { draft: CommentContent; caret: number } => {
  const written = mentionLabel(person.name);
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

/** What a comment's field remembers between two keys. */
export type CommentFieldState = {
  held: CommentContent;
  caret: number;
  /** Which person of the open list is marked. */
  active: number;
  /** The `@` whose list was put away with Escape. */
  dismissedAt: number | null;
};

export const EMPTY_COMMENT_FIELD: CommentFieldState = {
  held: { body: "", mentions: [] },
  caret: 0,
  active: 0,
  dismissedAt: null,
};

/**
 * The draft a field shows for the text its editor owns, and the person asked
 * for at the caret. A change the editor made itself moves the names along.
 */
export const readCommentField = (
  { caret, dismissedAt, held }: CommentFieldState,
  value: string,
) => {
  const draft = held.body === value ? held : withBody(held, value, undefined);
  const typed = personQuery(draft, caret);
  return { draft, asked: typed?.start === dismissedAt ? null : typed };
};

type FieldKeyEvent = {
  key: string;
  shiftKey: boolean;
  nativeEvent: { isComposing: boolean };
  preventDefault: () => void;
  stopPropagation: () => void;
};

type CommentFieldActionsOptions<Person> = {
  draft: CommentContent;
  asked: PersonQuery | null;
  /** The people the open list shows. */
  shown: readonly Person[];
  /** Which of them is marked. */
  active: number;
  setState: (change: (state: CommentFieldState) => CommentFieldState) => void;
  /** The people are still being read. */
  pending: boolean;
  /** Runs a change so that the field holds it on return. */
  flush: (change: () => void) => void;
  onWrite: (draft: CommentContent) => void;
  /** The field, for the caret to follow a chosen name. */
  readField: () => {
    focus: (options: { preventScroll: boolean }) => void;
    setSelectionRange: (start: number, end: number) => void;
  } | null;
};

/** What writing, choosing a person and the keys do to a comment's field. */
export const commentFieldActions = <
  Person extends { userId: string; name: string },
>({
  active,
  asked,
  draft,
  flush,
  onWrite,
  pending,
  readField,
  setState,
  shown,
}: CommentFieldActionsOptions<Person>) => {
  const write = (held: CommentContent, caret: number) => {
    setState(() => ({ held, caret, active: 0, dismissedAt: null }));
    onWrite(held);
  };

  const choose = (person: Person) => {
    if (asked === null) {
      return;
    }
    const chosen = withPerson(draft, asked, person);
    // The caret can only follow the name once the field holds it.
    flush(() => {
      write(chosen.draft, chosen.caret);
    });
    const field = readField();
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(chosen.caret, chosen.caret);
  };

  /** Whether the open list has a use for the key, which it then acts on. */
  const actOnKey = (key: string, shiftKey: boolean) => {
    if (asked === null) {
      return false;
    }
    if (key === "Escape") {
      setState((state) => ({ ...state, dismissedAt: asked.start }));
      return true;
    }
    if (key === "Enter" && pending) {
      return true;
    }
    if (shown.length === 0) {
      return false;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : shown.length - 1;
      const marked = (active + step) % shown.length;
      setState((state) => ({ ...state, active: marked }));
      return true;
    }
    if (key !== "Tab" && (key !== "Enter" || shiftKey)) {
      return false;
    }
    const person = shown.at(active);
    if (person !== undefined) {
      choose(person);
    }
    return true;
  };

  return {
    choose,
    /** Gives a key to the open list; false when it is the comment's own. */
    takeKey: (event: FieldKeyEvent) => {
      if (
        event.nativeEvent.isComposing ||
        !actOnKey(event.key, event.shiftKey)
      ) {
        return false;
      }
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    write,
  };
};

/** The draft as it is stored. */
export const settledDraft = (draft: CommentContent): CommentContent =>
  commentContent(commentParts(draft));
