import type { Ref } from "react";

import { DocxEditor as FolioDocxEditor } from "@stll/folio-react";
import type { DocxEditorProps, DocxEditorRef } from "@stll/folio-react";

import { getWordEditAuthorName } from "@/features/chat/hooks/use-chat-user-context";
import { reportActionFailure } from "@/lib/analytics/action-failure";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isCancellation } from "@/lib/errors/api";
import { folioUIComponents } from "@/lib/folio-ui-components";

import { useDocxOutlineDepth } from "./use-docx-outline-depth";

export type { DocxEditorProps, DocxEditorRef } from "@stll/folio-react";

/**
 * The controlled `comments` array `DocxEditor` reads and emits through
 * `onCommentsChange`. Derived from the prop so app code (the file-chat comment
 * tools) can type its comment-state round-trip without importing folio-core's
 * `Comment` directly (web depends on `@stll/folio-react`, not `folio-core`).
 */
export type DocxComments = NonNullable<DocxEditorProps["comments"]>;

/**
 * App-bound `DocxEditor`: folio's editor with the app's design-system chrome
 * (`folioUIComponents`) pre-bound, so no render site can forget to inject the
 * override. This is the single source of truth for the binding; app code should
 * import `DocxEditor` from here rather than from `@stll/folio-react` directly. A
 * caller may still override individual primitives by passing its own
 * `components`, which take precedence over the shared override.
 *
 * Tracked changes and comments carry the signed-in user's name unless the
 * caller passes `author`. Public pages have no user, so folio's default stays.
 */
export const DocxEditor = (
  props: DocxEditorProps & { ref?: Ref<DocxEditorRef> },
) => {
  const { depth, setDepth } = useDocxOutlineDepth();
  const user = useMaybeAuthenticatedUser();
  const author = props.author ?? (user ? getWordEditAuthorName(user) : "");
  return (
    <FolioDocxEditor
      {...props}
      {...(author === "" ? {} : { author })}
      onError={(error) => {
        if (!isCancellation(error)) {
          reportActionFailure("docx-editor");
        }
        props.onError?.(error);
      }}
      outlineDepth={props.outlineDepth ?? depth}
      onOutlineDepthChange={props.onOutlineDepthChange ?? setDepth}
      components={{ ...folioUIComponents, ...props.components }}
    />
  );
};
