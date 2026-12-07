import { useTranslations } from "use-intl";

import Tooltip from "@/components/tooltip";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { LIBRARY_EDITOR_SLOT_CLASS } from "@/features/knowledge/views/intelligence-library.pending";
import { getDisplayName } from "@/lib/get-display-name";
import type { LibraryEditor } from "@/lib/knowledge/intelligence-library.logic";

/**
 * The member who last changed a library item, as a small avatar at the end
 * of its row with "Last changed by …" on hover. Where no member is known the
 * place stays, empty, so the rows of a list keep their columns; a phone's
 * row leaves it out, as it does the date.
 *
 * It takes no focus and no name of its own: the row's one keyboard stop
 * points `aria-describedby` at `descriptionId`, which holds the sentence, so
 * it is announced once, on that stop, also where the avatar is not drawn.
 */
export const LibraryEditorAvatar = ({
  descriptionId,
  editor,
}: {
  descriptionId: string;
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
          aria-hidden="true"
          className="text-3xs size-6"
          image={editor.image}
          name={name}
        />
      </Tooltip>
      <span hidden id={descriptionId}>
        {label}
      </span>
    </span>
  );
};
