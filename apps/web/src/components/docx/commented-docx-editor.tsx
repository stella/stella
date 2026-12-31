import { useContext } from "react";
import type { ComponentProps } from "react";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { DocxEditor } from "./app-docx-editor";
import { DocumentCommentInput } from "./document-comment-input";
import {
  DocumentCommentContext,
  useDocumentCommentMentions,
} from "./document-comment-mentions";
import type { DocumentCommentHolder } from "./document-comment-mentions";
import { DocxReadingPlaceContext } from "./docx-reading-position";
import { useOpeningScrollTop } from "./use-shown-document";

const COMMENT_COMPONENTS = {
  CommentComposerInput: DocumentCommentInput,
} as const;

type CommentedDocxEditorProps = Omit<
  ComponentProps<typeof DocxEditor>,
  "components" | "onCommentSubmitted"
> & {
  commentHolder: DocumentCommentHolder | null;
  workspaceId: string;
};

/** The editor of a matter's document, whose comments can name colleagues. */
export const CommentedDocxEditor = ({
  commentHolder,
  initialScrollTop: savedScrollTop,
  onCompatibilityChange,
  onScrollTopChange: saveScrollTop,
  workspaceId,
  ...editor
}: CommentedDocxEditorProps) => {
  const place = useContext(DocxReadingPlaceContext);
  useLayoutSyncEffect(() => {
    place?.mounted();
  }, [place]);
  const { initialScrollTop, noteDocumentLoaded, onScrollTopChange } =
    useOpeningScrollTop(savedScrollTop, saveScrollTop);
  const { context, onCommentSubmitted } = useDocumentCommentMentions({
    holder: commentHolder,
    workspaceId,
  });
  return (
    <DocumentCommentContext value={context}>
      <DocxEditor
        {...editor}
        {...(initialScrollTop === undefined ? {} : { initialScrollTop })}
        {...(onScrollTopChange === undefined ? {} : { onScrollTopChange })}
        onCompatibilityChange={(compatibility) => {
          noteDocumentLoaded();
          onCompatibilityChange?.(compatibility);
        }}
        components={COMMENT_COMPONENTS}
        onCommentSubmitted={onCommentSubmitted}
      />
    </DocumentCommentContext>
  );
};
