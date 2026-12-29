import { useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import Document from "@tiptap/extension-document";
import MentionExtension from "@tiptap/extension-mention";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react";
import type { Editor, NodeViewProps } from "@tiptap/react";
import type { SuggestionProps } from "@tiptap/suggestion";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { commentContent, commentParts } from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { peopleMatching } from "@stll/api-contract/list-search";
import { Button } from "@stll/ui/button";
import {
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { Popover, PopoverPopup } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { useIsMobile } from "@stll/ui/use-mobile";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import {
  documentOfParts,
  partsOfDocument,
} from "@/components/comments/comment-document.logic";
import {
  holdsNothingNewer,
  isSameComment,
  NO_COMMENT,
} from "@/components/comments/comment-draft.logic";
import type {
  CommentAnswer,
  CommentDraft,
} from "@/components/comments/comment-draft.logic";
import { PeopleList } from "@/components/comments/people-list";
import type {
  CommentPeople,
  CommentPerson,
} from "@/components/comments/people-list";
import { ReferenceChip } from "@/components/references/reference-chip";
import { detached } from "@/lib/detached";

const PersonChipNode = ({ node }: NodeViewProps) => (
  <NodeViewWrapper as="span" className="inline">
    <ReferenceChip
      interactive={false}
      reference={{
        type: "user",
        userId: String(node.attrs["id"]),
        label: String(node.attrs["label"]),
      }}
    />
  </NodeViewWrapper>
);

const PersonMentionNode = MentionExtension.extend({
  addNodeView: () => ReactNodeViewRenderer(PersonChipNode, { as: "span" }),
});

/** Empties the box after a save, which is nothing the person typed. A box on
 *  the page from the start has no editor on its first render. */
const emptyEditor = (editor: Editor | null) => {
  if (editor !== null && !editor.isDestroyed) {
    editor.commands.clearContent(false);
  }
};

type PickerState = {
  query: string;
  choose: (person: CommentPerson) => void;
};

export type CommentConsequence = {
  heading: string;
  explanation: string;
  submitLabel: string;
};

/** Where the words live while their box is not on the page. */
export type CommentDraftHolder = {
  value: CommentDraft | undefined;
  keep: (content: CommentContent) => void;
  /** Nothing differs from what is stored, or the person gave it up. */
  discard: () => void;
  /** Marks `content` as on its way; its answer goes to what is returned. */
  send: (content: CommentContent) => (answer: CommentAnswer) => void;
};

type CommentBoxProps = {
  people: CommentPeople;
  /** Names the box, and stands in it while it is empty. */
  label: string;
  submitLabel: string;
  /** The written comment being changed; a new one otherwise. */
  initial?: CommentContent;
  /** Someone pressed a button to write here, so the box takes the focus. */
  asked?: boolean | undefined;
  onCancel?: (() => void) | undefined;
  draft?: CommentDraftHolder | undefined;
  /** A quiet line in the box: who sees what is written. */
  footnote?: string | undefined;
  /**
   * What sending `content` also does, when it does more than comment: shown
   * above the buttons, and the send button is named after it.
   */
  consequence?:
    ((content: CommentContent) => CommentConsequence | null) | undefined;
  /** The words stay in the box until this settles without an error. */
  onSubmit: (content: CommentContent) => Promise<Result<void, unknown>>;
  /** What the box held is stored, also when an earlier box had sent it. */
  onSaved?: (() => void) | undefined;
};

/**
 * The box a comment is written in, with people behind `@`. Enter sends,
 * Shift+Enter breaks a line, Escape cancels an edit.
 */
export const CommentBox = ({
  people: view,
  label,
  submitLabel,
  initial,
  asked = false,
  onCancel,
  draft,
  footnote,
  consequence: consequenceOf,
  onSubmit,
  onSaved,
}: CommentBoxProps) => {
  const t = useTranslations();
  const boxRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [active, setActive] = useState(0);
  const [opensWith] = useState(draft?.value?.content ?? initial);
  const [content, setContent] = useState<CommentContent>(
    opensWith ?? NO_COMMENT,
  );

  const people = view.type === "items" ? view.items.people : [];
  const shown = peopleMatching(people, picker?.query ?? "");
  const empty = content.body === "";
  const isSending = draft?.value?.status === "saving";
  const consequence = consequenceOf?.(content) ?? null;

  const openPicker = useLatestCallback((next: PickerState) => {
    setPicker(next);
    setActive(0);
  });
  const closePicker = useLatestCallback(() => setPicker(null));
  const pickerKey = useLatestCallback((event: KeyboardEvent): boolean => {
    if (picker === null) {
      return false;
    }
    if (event.key === "Escape") {
      setPicker(null);
      return true;
    }
    if (shown.length === 0) {
      return false;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : shown.length - 1;
      setActive((index) => (index + step) % shown.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const person = shown.at(active);
      if (person !== undefined) {
        picker.choose(person);
      }
      return true;
    }
    return false;
  });
  // Words brought back with their tab are not a press to write.
  const [isBroughtBack] = useState(draft?.value !== undefined);
  const takesFocus = (initial !== undefined && !isBroughtBack) || asked;
  const [openedByPress] = useState(takesFocus);
  // Built once per box: options that change every render re-apply to the view.
  const [options] = useState(() => ({
    content:
      opensWith === undefined ? "" : documentOfParts(commentParts(opensWith)),
    extensions: [
      Document,
      Paragraph,
      Text,
      UndoRedo,
      Placeholder.configure({ placeholder: label }),
      PersonMentionNode.configure({
        suggestion: {
          items: () => [],
          render: () => {
            const show = (props: SuggestionProps) => {
              openPicker({
                query: props.query,
                choose: ({ userId, name }) =>
                  props.command({ id: userId, label: name }),
              });
            };
            return {
              onStart: show,
              onUpdate: show,
              onExit: closePicker,
              onKeyDown: ({ event }) => pickerKey(event),
            };
          },
        },
      }),
    ],
    editorProps: {
      attributes: {
        "aria-label": label,
        "aria-multiline": "true",
        class: "min-h-5 text-xs leading-5 outline-none wrap-anywhere",
        role: "textbox",
      },
    },
  }));
  const editor = useEditor({
    // A box opened by a press takes the next key, so its editor exists before
    // the press ends. One on the page from the start is also rendered on the
    // server, where there is no editor.
    immediatelyRender: openedByPress,
    content: options.content,
    extensions: options.extensions,
    editorProps: options.editorProps,
    onUpdate: ({ editor: current }) => {
      const next = commentContent(partsOfDocument(current.getJSON()));
      setContent(next);
      if (!isSending && isSameComment(next, initial ?? NO_COMMENT)) {
        draft?.discard();
      } else {
        draft?.keep(next);
      }
    },
  });

  useLayoutSyncEffect(() => {
    if (takesFocus) {
      editor.commands.focus("end");
    }
  }, [editor, takesFocus]);

  const finish = useLatestCallback(() => {
    emptyEditor(editor);
    setContent(NO_COMMENT);
    onSaved?.();
  });
  const hearAnswer = useLatestCallback(
    (answer: CommentAnswer, sent: CommentContent) => {
      if (answer === "saved" && holdsNothingNewer(content, sent)) {
        finish();
      }
    },
  );
  // An earlier box sent these words and is gone, so this one hears the answer.
  useMountEffect(() => {
    const held = draft?.value;
    if (held?.status !== "saving") {
      return undefined;
    }
    let isMounted = true;
    const hear = async () => {
      const answer = await held.answer;
      if (isMounted) {
        hearAnswer(answer, held.sent);
      }
    };
    detached(hear(), "comment-box.answer");
    return () => {
      isMounted = false;
    };
  });

  const submission = useBlockingSubmission({
    validate: () => !empty && !isSending,
    onSubmit: async () => {
      const settle = draft?.send(content);
      const saved = Result.isOk(await onSubmit(content));
      settle?.(saved ? "saved" : "refused");
      if (saved) {
        finish();
      }
    },
  });

  const boxKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    // An open list takes the keys, except Enter once it has nobody to choose:
    // the words then go out as they are written.
    const nobody = view.type !== "pending" && shown.length === 0;
    if (picker !== null && !(event.key === "Enter" && nobody)) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        editor.commands.splitBlock();
        return;
      }
      submission.submit(event);
      return;
    }
    if (event.key === "Escape" && onCancel !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };

  const peopleList =
    picker === null ? null : (
      <PeopleList
        activeId={shown.at(active)?.userId}
        onChoose={picker.choose}
        people={people}
        shown={shown}
        view={view}
      />
    );

  return (
    <Form layout="sections" onSubmit={submission.submit}>
      <BlockingFields pending={submission.pending}>
        <div
          className="border-input bg-background focus-within:border-ring rounded-lg border"
          ref={boxRef}
        >
          <EditorContent
            className="[&_.is-editor-empty:first-child]:before:text-muted-foreground px-2.5 pt-2 [&_.is-editor-empty:first-child]:before:pointer-events-none [&_.is-editor-empty:first-child]:before:float-start [&_.is-editor-empty:first-child]:before:h-0 [&_.is-editor-empty:first-child]:before:content-[attr(data-placeholder)]"
            editor={editor}
            onKeyDownCapture={boxKey}
          />
          {/* A phone has no room beside the words: the list opens inside the
              field, so what is being answered stays in view. */}
          {isMobile && peopleList !== null && (
            <div className="mt-2 border-y">
              <ScrollArea className="h-auto max-h-60">{peopleList}</ScrollArea>
            </div>
          )}
          {consequence !== null && (
            <div className="px-2.5 pt-2 text-xs" role="status">
              <p className="font-medium">{consequence.heading}</p>
              <p className="text-muted-foreground mt-0.5">
                {consequence.explanation}
              </p>
            </div>
          )}
          <div className="flex items-center justify-end gap-1 p-1.5">
            {footnote !== undefined && (
              <p className="text-muted-foreground text-2xs me-auto ps-1">
                {footnote}
              </p>
            )}
            {onCancel !== undefined && (
              <Button
                onClick={onCancel}
                size="xs"
                type="button"
                variant="ghost"
              >
                {t("common.cancel")}
              </Button>
            )}
            <Button
              disabled={empty}
              disabledReason={t("inspector.review.enterNote")}
              enterSends
              loading={submission.pending || isSending}
              size="xs"
              type="submit"
            >
              {consequence?.submitLabel ?? submitLabel}
            </Button>
          </div>
          {picker !== null && !isMobile && (
            <Popover
              onOpenChange={(open) => {
                if (!open) {
                  setPicker(null);
                }
              }}
              open
            >
              <PopoverPopup
                align="start"
                anchor={boxRef}
                className="w-(--anchor-width) max-w-88"
                finalFocus={false}
                initialFocus={false}
                padding="none"
              >
                <ScrollArea className="h-auto max-h-72">
                  {peopleList}
                </ScrollArea>
              </PopoverPopup>
            </Popover>
          )}
        </div>
      </BlockingFields>
    </Form>
  );
};
