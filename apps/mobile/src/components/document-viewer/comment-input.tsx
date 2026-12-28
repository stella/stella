import { createContext, use, useRef, useState } from "react";
import type { ComponentProps, CSSProperties, RefObject } from "react";
import { flushSync } from "react-dom";

import { panic } from "better-result";

import {
  commentFieldActions,
  EMPTY_COMMENT_FIELD,
  readCommentField,
  withBody,
} from "@stll/api-contract/comment-draft";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import type { FolioUIComponents } from "@stll/folio-react";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";

import type {
  CommentDrafts,
  CommentPeople,
  CommentPeopleWords,
  CommentPerson,
} from "./comment-people";

type CommentInputHost = {
  draftsRef: RefObject<CommentDrafts>;
  listPeople: () => Promise<CommentPeople>;
  words: CommentPeopleWords;
};

/** The composer sits deep in folio's editor, which passes it nothing of the
 *  app's. */
export const CommentInputContext = createContext<CommentInputHost | null>(null);

const useCommentInputHost = () =>
  use(CommentInputContext) ??
  panic("A document's comment was written outside its page");

type CommentInputProps = ComponentProps<
  NonNullable<FolioUIComponents["CommentComposerInput"]>
>;

type PeopleLoad = CommentPeople | { type: "loading" };

/** The people a comment can name, read when the list first opens and again
 *  after a failure. */
const usePeople = (open: boolean) => {
  const { listPeople } = useCommentInputHost();
  const [load, setLoad] = useState<PeopleLoad>({ type: "loading" });
  const read = useLatestCallback(() => {
    void listPeople().then(setLoad);
  });
  useExternalSyncEffect(() => {
    if (open) {
      read();
    }
  }, [open, read]);
  return {
    load,
    retry: () => {
      setLoad({ type: "loading" });
      read();
    },
  };
};

/**
 * The field a comment on a document is written in. `@` lists people under the
 * words, inside the comment's card, so both stay in view above the keyboard.
 * The file keeps the plain `@Name`; whom it means goes beside it.
 */
export const CommentInput = ({
  "aria-label": label,
  inputRef,
  kind,
  onChange,
  onKeyDown,
  placeholder,
  value,
}: CommentInputProps) => {
  const { draftsRef } = useCommentInputHost();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const attach = useLatestCallback((node: HTMLTextAreaElement | null) => {
    fieldRef.current = node;
    inputRef(node);
  });
  const [state, setState] = useState(EMPTY_COMMENT_FIELD);
  const { asked, draft } = readCommentField(state, value);
  const { load, retry } = usePeople(asked !== null);
  const shown =
    asked === null || load.type !== "people"
      ? []
      : peopleMatching(load.people, asked.query);

  // A comment put away takes along whom it named.
  useMountEffect(() => {
    const drafts = draftsRef.current;
    return () => {
      drafts.delete(kind);
    };
  });

  const keep = useLatestCallback((next: CommentContent) => {
    draftsRef.current.set(kind, next);
    onChange(next.body);
  });
  const readField = useLatestCallback(() => fieldRef.current);
  const { choose, takeKey, write } = commentFieldActions({
    active: state.active,
    asked,
    draft,
    flush: (update) => {
      flushSync(update);
    },
    onWrite: keep,
    pending: load.type === "loading",
    readField,
    setState,
    shown,
  });

  return (
    <div>
      {/* oxlint-disable-next-line no-native-ui/no-native-textarea -- a page folio draws in: the app's own field is React Native here */}
      <textarea
        aria-label={label}
        onChange={({ currentTarget }) => {
          write(
            withBody(draft, currentTarget.value, currentTarget.selectionEnd),
            currentTarget.selectionEnd,
          );
        }}
        onKeyDown={(event) => {
          if (!takeKey(event)) {
            onKeyDown(event);
          }
        }}
        onSelect={({ currentTarget }) => {
          const caret = currentTarget.selectionEnd;
          setState((current) => ({ ...current, caret }));
        }}
        placeholder={placeholder}
        ref={attach}
        rows={kind === "comment" ? 3 : 2}
        style={FIELD}
        value={value}
      />
      {asked === null ? null : (
        <PeopleRows
          activeId={shown.at(state.active)?.userId}
          load={load}
          onChoose={choose}
          onRetry={retry}
          shown={shown}
        />
      )}
    </div>
  );
};

type PeopleRowsProps = {
  activeId: string | undefined;
  load: PeopleLoad;
  onChoose: (person: CommentPerson) => void;
  onRetry: () => void;
  shown: readonly CommentPerson[];
};

const PeopleRows = ({
  activeId,
  load,
  onChoose,
  onRetry,
  shown,
}: PeopleRowsProps) => {
  const { words } = useCommentInputHost();
  switch (load.type) {
    case "loading":
      return (
        <p aria-busy="true" style={NOTE}>
          …
        </p>
      );
    case "failed":
      return (
        <p role="alert" style={NOTE}>
          {words.failed}{" "}
          {/* oxlint-disable-next-line no-native-ui/no-native-button -- a page folio draws in: the app's own button is React Native here */}
          <button onClick={onRetry} style={RETRY} type="button">
            {words.retry}
          </button>
        </p>
      );
    case "people":
      return shown.length === 0 ? (
        <p style={NOTE}>{words.nobody}</p>
      ) : (
        <div style={LIST}>
          {shown.map((person) => (
            // oxlint-disable-next-line no-native-ui/no-native-button -- a page folio draws in: the app's own button is React Native here
            <button
              aria-current={person.userId === activeId}
              key={person.userId}
              onClick={() => {
                onChoose(person);
              }}
              // The words being written keep the focus.
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              style={person.userId === activeId ? MARKED_ROW : ROW}
              type="button"
            >
              <Avatar person={person} />
              <span style={NAMES}>
                <span style={LINE}>{person.name}</span>
                {load.people.some(
                  ({ name, userId }) =>
                    name === person.name && userId !== person.userId,
                ) ? (
                  <span style={{ ...LINE, ...QUIET }}>{person.email}</span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      );
    default:
      load satisfies never;
      return panic("Unhandled people read");
  }
};

const Avatar = ({ person }: { person: CommentPerson }) => {
  const [failed, setFailed] = useState(false);
  if (person.image && !failed) {
    return (
      <img
        alt=""
        onError={() => {
          setFailed(true);
        }}
        src={person.image}
        style={AVATAR}
      />
    );
  }
  const words = person.name.trim().split(/\s+/u);
  const initials = [words.at(0), words.length > 1 ? words.at(-1) : undefined]
    .map((word) => word?.at(0) ?? "")
    .join("");
  return (
    <span aria-hidden style={AVATAR}>
      {initials.toUpperCase()}
    </span>
  );
};

// A DOM bundle has no utility styles; the colours are stella's tokens.
const FIELD: CSSProperties = {
  background: "var(--background)",
  border: "1px solid var(--input)",
  borderRadius: 8,
  boxSizing: "border-box",
  color: "var(--foreground)",
  fontFamily: "inherit",
  // Below 16px WebKit zooms the page into the field.
  fontSize: 16,
  lineHeight: "22px",
  outline: "none",
  padding: "8px 10px",
  resize: "none",
  width: "100%",
};
const QUIET: CSSProperties = { color: "var(--muted-foreground)", fontSize: 13 };
const NOTE: CSSProperties = { ...QUIET, margin: "8px 2px" };
const RETRY: CSSProperties = {
  background: "none",
  border: 0,
  color: "var(--foreground)",
  font: "inherit",
  minHeight: 44,
  textDecoration: "underline",
};
const LIST: CSSProperties = {
  border: "1px solid var(--border)",
  borderRadius: 10,
  marginTop: 8,
  maxHeight: 240,
  overflowY: "auto",
};
const ROW: CSSProperties = {
  alignItems: "center",
  background: "none",
  border: 0,
  color: "var(--foreground)",
  display: "flex",
  font: "inherit",
  gap: 10,
  minHeight: 44,
  padding: "6px 10px",
  textAlign: "start",
  width: "100%",
};
const MARKED_ROW: CSSProperties = { ...ROW, background: "var(--accent)" };
const NAMES: CSSProperties = {
  display: "flex",
  flex: 1,
  flexDirection: "column",
  minWidth: 0,
};
const LINE: CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};
const AVATAR: CSSProperties = {
  alignItems: "center",
  background: "var(--muted)",
  borderRadius: 14,
  color: "var(--foreground)",
  display: "flex",
  flexShrink: 0,
  fontSize: 12,
  fontWeight: 600,
  height: 28,
  justifyContent: "center",
  objectFit: "cover",
  width: 28,
};
