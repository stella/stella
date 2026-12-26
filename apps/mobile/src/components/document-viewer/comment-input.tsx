import { createContext, use, useRef, useState } from "react";
import type { ComponentProps, CSSProperties, RefObject } from "react";
import { flushSync } from "react-dom";

import { panic } from "better-result";

import {
  personQuery,
  withBody,
  withPerson,
} from "@stll/api-contract/comment-draft";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import type { FolioUIComponents } from "@stll/folio-react";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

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
  const [held, setHeld] = useState<CommentContent>({ body: "", mentions: [] });
  const [caret, setCaret] = useState(0);
  // The editor owns the text; a change it made itself moves the names along.
  const draft = held.body === value ? held : withBody(held, value, undefined);
  const asked = personQuery(draft, caret);

  const write = (next: CommentContent, nextCaret: number) => {
    draftsRef.current.set(kind, next);
    setHeld(next);
    setCaret(nextCaret);
    onChange(next.body);
  };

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
        onKeyDown={onKeyDown}
        onSelect={({ currentTarget }) => {
          setCaret(currentTarget.selectionEnd);
        }}
        placeholder={placeholder}
        ref={attach}
        rows={kind === "comment" ? 3 : 2}
        style={FIELD}
        value={value}
      />
      {asked === null ? null : (
        <PeopleRows
          onChoose={(person) => {
            const chosen = withPerson(draft, asked, person);
            // The caret can only follow the name once the field holds it.
            flushSync(() => {
              write(chosen.draft, chosen.caret);
            });
            fieldRef.current?.focus({ preventScroll: true });
            fieldRef.current?.setSelectionRange(chosen.caret, chosen.caret);
          }}
          query={asked.query}
        />
      )}
    </div>
  );
};

const PeopleRows = ({
  onChoose,
  query,
}: {
  onChoose: (person: CommentPerson) => void;
  query: string;
}) => {
  const { listPeople, words } = useCommentInputHost();
  const [load, setLoad] = useState<CommentPeople | { type: "loading" }>({
    type: "loading",
  });
  const read = () => {
    void listPeople().then(setLoad);
  };
  useMountEffect(() => {
    read();
  });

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
          <button
            onClick={() => {
              setLoad({ type: "loading" });
              read();
            }}
            style={RETRY}
            type="button"
          >
            {words.retry}
          </button>
        </p>
      );
    case "people": {
      const shown = peopleMatching(load.people, query);
      return shown.length === 0 ? (
        <p style={NOTE}>{words.nobody}</p>
      ) : (
        <div style={LIST}>
          {shown.map((person) => (
            // oxlint-disable-next-line no-native-ui/no-native-button -- a page folio draws in: the app's own button is React Native here
            <button
              key={person.userId}
              onClick={() => {
                onChoose(person);
              }}
              // The words being written keep the focus.
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              style={ROW}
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
    }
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
