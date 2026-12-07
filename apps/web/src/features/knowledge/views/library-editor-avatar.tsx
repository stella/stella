import { useTranslations } from "use-intl";

import Tooltip from "@/components/tooltip";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { LIBRARY_EDITOR_SLOT_CLASS } from "@/features/knowledge/views/intelligence-library.pending";
import { getDisplayName } from "@/lib/get-display-name";
import type { LibraryEditor } from "@/lib/knowledge/intelligence-library.logic";

/**
 * The member who last changed a library item, as a small avatar at the end
 * of its row, named "Last changed by …" for assistive technology and on
 * hover. Where no member is known the place stays, empty, so the rows of a
 * list keep their columns. It takes no focus: the row it sits in is the
 * keyboard stop, and the avatar's name is part of that row's.
 */
export const LibraryEditorAvatar = ({
  editor,
}: {
  editor: LibraryEditor | null;
}) => {
  const t = useTranslations();
  if (editor === null) {
    return (
      <span className={LIBRARY_EDITOR_SLOT_CLASS} data-slot="library-editor" />
    );
  }
  const name = getDisplayName(editor.name) ?? t("common.unknownUser");
  const label = t("knowledge.library.lastChangedBy", { name });
  return (
    <span className={LIBRARY_EDITOR_SLOT_CLASS} data-slot="library-editor">
      <Tooltip content={label} render={<span className="flex" />}>
        <UserIdentityAvatar
          aria-label={label}
          className="text-3xs size-6"
          image={editor.image}
          name={name}
          role="img"
        />
      </Tooltip>
    </span>
  );
};
