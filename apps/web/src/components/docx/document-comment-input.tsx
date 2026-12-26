import { useRef, useState } from "react";
import type {
  ComponentProps,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import {
  personListKey,
  personQuery,
  withBody,
  withPerson,
} from "@stll/api-contract/comment-draft";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import type { FolioUIComponents } from "@stll/folio-react";
import { useMountEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";
import { Popover, PopoverPopup } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";
import { useIsMobile } from "@stll/ui/use-mobile";

import { PeopleList } from "@/components/comments/people-list";
import type { CommentPerson } from "@/components/comments/people-list";
import { useDocumentComment } from "@/components/docx/document-comment-mentions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { taskPeopleOptions } from "@/lib/workspaces/queries/task-comments";

type DocumentCommentInputProps = ComponentProps<
  NonNullable<FolioUIComponents["CommentComposerInput"]>
>;

/**
 * The field a comment on a document is written in, with the people who can
 * open the matter behind `@`. The file keeps the plain `@Name`; whom it means
 * goes beside it, through the document's comment context.
 */
export const DocumentCommentInput = ({
  "aria-label": label,
  inputRef,
  kind,
  onChange,
  onKeyDown,
  placeholder,
  value,
}: DocumentCommentInputProps) => {
  const { draftsRef, workspaceId } = useDocumentComment();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const isMobile = useIsMobile();
  const boxRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const field = useComposedRefs<HTMLTextAreaElement>(fieldRef, inputRef);
  const [held, setHeld] = useState<CommentContent>({ body: "", mentions: [] });
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  /** The `@` whose list was put away with Escape. */
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  // A comment put away takes along whom it named.
  useMountEffect(() => {
    const drafts = draftsRef.current;
    return () => {
      drafts.delete(kind);
    };
  });

  // The editor owns the text; a change it made itself moves the names along.
  const draft = held.body === value ? held : withBody(held, value, undefined);
  const typed = personQuery(draft, caret);
  const asked = typed?.start === dismissedAt ? null : typed;

  const view = queryView(
    useQuery(
      taskPeopleOptions({
        viewer: { organizationId: activeOrganizationId, userId },
        workspaceId,
      }),
    ),
  );
  useQueryViewError(view, "DocumentCommentInput:people-query");
  const people = view.type === "items" ? view.items.people : [];
  const shown = asked === null ? [] : peopleMatching(people, asked.query);

  const write = (next: CommentContent, nextCaret: number) => {
    draftsRef.current.set(kind, next);
    setHeld(next);
    setCaret(nextCaret);
    setActive(0);
    setDismissedAt(null);
    onChange(next.body);
  };

  const choose = (person: CommentPerson) => {
    if (asked === null) {
      return;
    }
    const chosen = withPerson(draft, asked, person);
    // The caret can only follow the name once the field holds it.
    flushSync(() => write(chosen.draft, chosen.caret));
    fieldRef.current?.focus({ preventScroll: true });
    fieldRef.current?.setSelectionRange(chosen.caret, chosen.caret);
  };

  /** Whether the open list took the key. */
  const pickerKey = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (asked === null || event.nativeEvent.isComposing) {
      return false;
    }
    const step = personListKey({
      active,
      key: event.key,
      pending: view.type === "pending",
      shiftKey: event.shiftKey,
      shown: shown.length,
    });
    switch (step.type) {
      case "leave":
        return false;
      case "stay":
        return true;
      case "close":
        setDismissedAt(asked.start);
        return true;
      case "mark":
        setActive(step.index);
        return true;
      case "choose": {
        const person = shown.at(active);
        if (person !== undefined) {
          choose(person);
        }
        return true;
      }
      default:
        step satisfies never;
        return panic("Unhandled key in the list of people");
    }
  };

  const peopleList =
    asked === null ? null : (
      <PeopleList
        activeId={shown.at(active)?.userId}
        onChoose={choose}
        people={people}
        shown={shown}
        view={view}
      />
    );

  return (
    <div ref={boxRef}>
      <Textarea
        aria-label={label}
        maxRows={8}
        onChange={({ currentTarget }) =>
          write(
            withBody(draft, currentTarget.value, currentTarget.selectionEnd),
            currentTarget.selectionEnd,
          )
        }
        onKeyDown={(event) => {
          if (pickerKey(event)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          onKeyDown(event);
        }}
        onSelect={({ currentTarget }) => setCaret(currentTarget.selectionEnd)}
        placeholder={placeholder}
        ref={field}
        rows={kind === "comment" ? 3 : 1}
        size="sm"
        value={value}
      />
      {/* A phone has no room beside the words: the list opens under them. */}
      {isMobile && peopleList !== null && (
        <div className="mt-2 border-y">
          <ScrollArea className="h-auto max-h-60">{peopleList}</ScrollArea>
        </div>
      )}
      {!isMobile && peopleList !== null && asked !== null && (
        <Popover
          onOpenChange={(open) => {
            if (!open) {
              setDismissedAt(asked.start);
            }
          }}
          open
        >
          <PopoverPopup
            align="start"
            anchor={boxRef}
            className="w-(--anchor-width) max-w-88 min-w-56"
            finalFocus={false}
            initialFocus={false}
            padding="none"
          >
            <ScrollArea className="h-auto max-h-72">{peopleList}</ScrollArea>
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
};
