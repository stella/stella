import type { Node } from "@tiptap/pm/model";
import { useTranslations } from "use-intl";

import type { DocxEditorProps } from "@stll/folio-react";

import { normalizeAnonymizationSelection } from "@/components/inspector/anonymization-selection";
import { useInspectorAnonymizationStore } from "@/components/inspector/inspector-anonymization-store";

const ANONYMIZE = "anonymize-selection";

type SelectionMenuOptions = {
  fieldId: string;
  getDocument: () => Node | undefined;
  existing?: Pick<
    DocxEditorProps,
    "customContextMenuItems" | "onCustomContextAction"
  >;
};

export const useDocxSelectionMenu = ({
  fieldId,
  getDocument,
  existing,
}: SelectionMenuOptions) => {
  const t = useTranslations();
  const action = useInspectorAnonymizationStore((state) =>
    state.selectionActions.get(fieldId),
  );
  if (!action) {
    return existing;
  }

  const anonymize = {
    id: ANONYMIZE,
    label: t("inspector.anonymization.contextMenuAddAction"),
    requiresSelection: true,
    allowInReadOnly: true,
  };
  return {
    customContextMenuItems: existing?.customContextMenuItems
      ? [...existing.customContextMenuItems, anonymize]
      : [anonymize],
    onCustomContextAction: (
      id: string,
      range: { from: number; to: number },
    ) => {
      if (id !== ANONYMIZE) {
        existing?.onCustomContextAction?.(id, range);
        return;
      }
      // Right-click can collapse the live selection. Folio snapshots the
      // range when opening the menu. A closed facet must not receive it.
      if (
        useInspectorAnonymizationStore
          .getState()
          .selectionActions.get(fieldId) !== action
      ) {
        return;
      }
      const doc = getDocument();
      const { from, to } = range;
      if (!doc || from < 0 || from >= to || to > doc.content.size) {
        return;
      }
      const selected = normalizeAnonymizationSelection(
        doc.textBetween(from, to, " "),
      );
      if (selected !== null) {
        action(selected);
      }
    },
  };
};
