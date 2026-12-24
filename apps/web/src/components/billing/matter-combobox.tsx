import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";

import type { useBlockingSubmission } from "@/components/blocking-form";
import { entitySummariesOptions } from "@/lib/workspaces/queries/entities";

type MatterComboboxProps = {
  workspaceId: string;
  value: string;
  placeholder?: string;
  popup?: ReturnType<ReturnType<typeof useBlockingSubmission>["picker"]>;
  onChange: (matterId: string) => void;
  /** Names the field where no FieldLabel does. */
  "aria-label"?: string;
};

export const MatterCombobox = ({
  workspaceId,
  value,
  onChange,
  placeholder,
  popup,
  "aria-label": ariaLabel,
}: MatterComboboxProps) => {
  const t = useTranslations();
  // The work items (documents, folders, tasks) inside one matter that billing
  // calls its "matters"; not matters themselves, so no matter icon.
  const { data: workItems } = useSuspenseQuery(
    entitySummariesOptions(workspaceId),
  );

  return (
    <Combobox
      {...popup}
      onValueChange={(val) => {
        if (val) {
          onChange(val);
        }
      }}
      value={value || null}
    >
      <ComboboxInput
        aria-label={ariaLabel}
        placeholder={placeholder ?? t("billing.selectMatter")}
        size="default"
        triggerLabel={t("common.showOptions")}
      />
      <ComboboxPopup>
        <ComboboxList>
          {workItems.map((workItem) => (
            <ComboboxItem key={workItem.id} value={workItem.id}>
              {workItem.name}
            </ComboboxItem>
          ))}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
};
