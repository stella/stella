import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";

import { StoredNow } from "@/components/billing/stored-now";
import type { StoredChange } from "@/components/billing/stored-now.logic";
import type { useBlockingSubmission } from "@/components/blocking-form";
import { entitySummariesOptions } from "@/lib/workspaces/queries/entities";

type MatterComboboxProps = {
  workspaceId: string;
  value: string;
  placeholder?: string;
  popup?: ReturnType<ReturnType<typeof useBlockingSubmission>["picker"]>;
  onChange: (matterId: string) => void;
  /** The work item someone else stored while this one was picked. */
  stored?: StoredChange | undefined;
  /** Names the field where no FieldLabel does. */
  "aria-label"?: string;
};

export const MatterCombobox = ({
  workspaceId,
  value,
  onChange,
  placeholder,
  popup,
  stored,
  "aria-label": ariaLabel,
}: MatterComboboxProps) => {
  const t = useTranslations();
  // The work items (documents, folders, tasks) inside one matter that billing
  // calls its "matters"; not matters themselves, so no matter icon.
  const { data: workItems } = useSuspenseQuery(
    entitySummariesOptions(workspaceId),
  );

  const nameOf = (id: string) =>
    workItems.find((workItem) => workItem.id === id)?.name ??
    t("billing.quickEntry.unopenedItem");

  return (
    <>
      <Combobox
        {...popup}
        itemToStringLabel={nameOf}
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
      <StoredNow
        change={
          stored && {
            ...stored,
            text: nameOf(stored.text),
          }
        }
      />
    </>
  );
};
