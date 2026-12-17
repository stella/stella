import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type {
  MarkdownHybridEditorProps,
  MarkdownSelection,
} from "@stll/markdown-editor";
import { useExternalSyncEffect } from "@stll/ui/effects";

import {
  SelectionCommentAction,
  SelectionCommentComposer,
} from "@/components/selection-comment";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { selectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import { detached } from "@/lib/detached";

import { canCommentOnSkill } from "./skill-history.logic";
import type { SkillCommentRow } from "./skill-history.logic";

type Range = { start: number; end: number };

type Props = {
  Editor?: typeof MarkdownHybridEditor;
  editor: MarkdownHybridEditorProps;
  comments: readonly SkillCommentRow[];
  revisionId: string | null;
  role: string | undefined;
  frontmatterLength: number;
  onSave: (
    input: Range & { revisionId: string; body: string },
  ) => Promise<void>;
};

/** The editor counts source characters from the visible body. The API counts
 * from the start of the stored revision, including hidden frontmatter. */
export const SkillCommentEditor = ({
  Editor = MarkdownHybridEditor,
  editor,
  comments,
  revisionId,
  role,
  frontmatterLength,
  onSave,
}: Props) => {
  const t = useTranslations();
  const [selection, setSelection] = useState<
    (MarkdownSelection & { boundaryRect: DOMRect }) | null
  >(null);
  const [draft, setDraft] = useState<Range | null>(null);
  const writable = revisionId !== null && canCommentOnSkill(role);
  const toolbar = useRef<HTMLDivElement>(null);
  const highlights = commentRanges({
    comments,
    revisionId,
    frontmatterLength,
    markdown: editor.markdown,
    draft,
  });
  const select = (next: MarkdownSelection | null) => {
    if (next === null) {
      setSelection(null);
      return;
    }
    const geometry = selectionToolbarAnchor({
      root: next.host,
      range: { caretRect: next.anchorRect },
    });
    setSelection(
      geometry === null
        ? null
        : { ...next, anchorRect: geometry.rect, boundaryRect: geometry.bounds },
    );
  };
  const doc = selection?.doc;
  const host = selection?.host;
  const clear = selection?.clear;
  useExternalSyncEffect(() => {
    if (!writable || !doc || !host || !clear) {
      return undefined;
    }
    const inside = (event: Event) =>
      event.target instanceof Node &&
      (host.contains(event.target) || toolbar.current?.contains(event.target));
    const dismiss = (event: Event) => {
      if (!inside(event)) {
        clear();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        !event.isComposing &&
        inside(event) &&
        event.key === "Escape"
      ) {
        clear();
      }
    };
    doc.addEventListener("keydown", escape);
    doc.addEventListener("pointerdown", dismiss, true);
    doc.addEventListener("focusin", dismiss);
    return () => {
      doc.removeEventListener("keydown", escape);
      doc.removeEventListener("pointerdown", dismiss, true);
      doc.removeEventListener("focusin", dismiss);
    };
  }, [doc, host, clear, writable]);

  return (
    <>
      {writable && draft && (
        <SelectionCommentComposer
          placement={{ type: "inline" }}
          item={{
            targetType: "skill",
            onCancel: () => setDraft(null),
            onSubmit: (body) => {
              detached(
                onSave({
                  revisionId,
                  start: draft.start + frontmatterLength,
                  end: draft.end + frontmatterLength,
                  body,
                }),
                "skill-history.add-comment",
              );
              setDraft(null);
            },
          }}
        />
      )}
      <Editor
        {...editor}
        readOnly
        highlights={highlights}
        onRangeSelection={writable && !draft ? select : undefined}
      />
      {writable && selection && !draft && (
        <SelectionToolbar
          onAttach={(element) => {
            toolbar.current = element;
          }}
          anchorRect={selection.anchorRect}
          boundaryRect={selection.boundaryRect}
          doc={selection.doc}
          ariaLabel={t("folio.comment")}
          className="reader-chrome"
        >
          <SelectionCommentAction
            onClick={() => {
              setDraft({ start: selection.start, end: selection.end });
              selection.clear();
              setSelection(null);
            }}
          />
        </SelectionToolbar>
      )}
    </>
  );
};

const commentRanges = ({
  comments,
  revisionId,
  frontmatterLength,
  markdown,
  draft,
}: Pick<Props, "comments" | "revisionId" | "frontmatterLength"> & {
  markdown: string;
  draft: Range | null;
}) => {
  const highlights: Range[] = [];
  for (const comment of comments) {
    const start = comment.rangeStart - frontmatterLength;
    const end = comment.rangeEnd - frontmatterLength;
    if (
      comment.revisionId === revisionId &&
      comment.resolvedAt === null &&
      start >= 0 &&
      end <= markdown.length &&
      start < end &&
      markdown.slice(start, end).startsWith(comment.anchorText)
    ) {
      highlights.push({ start, end });
    }
  }
  if (draft) {
    highlights.push(draft);
  }
  return highlights;
};
