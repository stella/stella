import { useRef, useState } from "react";
import type { ComponentProps } from "react";
import { flushSync } from "react-dom";

import { useQuery } from "@tanstack/react-query";

import {
  commentFieldActions,
  EMPTY_COMMENT_FIELD,
  readCommentField,
  withBody,
} from "@stll/api-contract/comment-draft";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import type { FolioUIComponents } from "@stll/folio-react";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";
import { Popover, PopoverPopup } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";
import { useIsMobile } from "@stll/ui/use-mobile";

import { PeopleList } from "@/components/comments/people-list";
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
  const [state, setState] = useState(EMPTY_COMMENT_FIELD);

  // A comment put away takes along whom it named.
  useMountEffect(() => {
    const drafts = draftsRef.current;
    return () => {
      drafts.delete(kind);
    };
  });

  const { asked, draft } = readCommentField(state, value);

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
    pending: view.type === "pending",
    readField,
    setState,
    shown,
  });

  const peopleList =
    asked === null ? null : (
      <PeopleList
        activeId={shown.at(state.active)?.userId}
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
          if (!takeKey(event)) {
            onKeyDown(event);
          }
        }}
        onSelect={({ currentTarget }) => {
          const caret = currentTarget.selectionEnd;
          setState((current) => ({ ...current, caret }));
        }}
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
              setState((current) => ({
                ...current,
                dismissedAt: asked.start,
              }));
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
