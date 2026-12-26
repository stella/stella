import type { ComponentProps } from "react";

import { DocxEditor } from "./app-docx-editor";
import { DocumentCommentInput } from "./document-comment-input";
import {
  DocumentCommentContext,
  useDocumentCommentMentions,
} from "./document-comment-mentions";
import type { DocumentCommentHolder } from "./document-comment-mentions";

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
  workspaceId,
  ...editor
}: CommentedDocxEditorProps) => {
  const { context, onCommentSubmitted } = useDocumentCommentMentions({
    holder: commentHolder,
    workspaceId,
  });
  return (
    <DocumentCommentContext value={context}>
      <DocxEditor
        {...editor}
        components={COMMENT_COMPONENTS}
        onCommentSubmitted={onCommentSubmitted}
      />
    </DocumentCommentContext>
  );
};
