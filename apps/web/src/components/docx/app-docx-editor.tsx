import type { Ref } from "react";

import { documentAuthorName } from "@stll/api-contract/document-comment";
import { CanonicalSessionRefusalError } from "@stll/folio-core/controller/canonicalSessionRefusalError";
import { DocxEditor as FolioDocxEditor } from "@stll/folio-react";
import type {
  DocxEditorProps as FolioDocxEditorProps,
  DocxEditorRef,
} from "@stll/folio-react";

import { reportActionFailure } from "@/lib/analytics/action-failure";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isCancellation } from "@/lib/errors/api";
import { folioUIComponents } from "@/lib/folio-ui-components";

import { useDocxOutlineDepth } from "./use-docx-outline-depth";

export type { DocxEditorRef } from "@stll/folio-react";

/**
 * No `comments`: folio makes the document match that list, so a host that has
 * not read the document's comments would remove them. The document owns them;
 * read and change them through the editor ref.
 */
export type DocxEditorProps = FolioDocxEditorProps & { comments?: never };

/** Folio keeps the current document and shows its own refusal notice. */
export const handleDocxEditorError = (
  error: Error,
  onError: DocxEditorProps["onError"],
) => {
  if (error instanceof CanonicalSessionRefusalError) {
    return;
  }
  if (!isCancellation(error)) {
    reportActionFailure("docx-editor");
  }
  onError?.(error);
};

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
  const author = props.author ?? (user ? documentAuthorName(user) : "");
  return (
    <FolioDocxEditor
      {...props}
      {...(author === "" ? {} : { author })}
      onError={(error) => handleDocxEditorError(error, props.onError)}
      outlineDepth={props.outlineDepth ?? depth}
      onOutlineDepthChange={props.onOutlineDepthChange ?? setDepth}
      components={{ ...folioUIComponents, ...props.components }}
    />
  );
};
