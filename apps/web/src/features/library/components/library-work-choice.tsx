import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { LIBRARY_WORK_SEARCH_MAX_LENGTH } from "@stll/api-contract/library";
import { BidiText } from "@stll/ui/bidi-text";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { useDebouncedCallback } from "@stll/ui/effects";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { libraryWorkChoicesOptions } from "@/features/library/library-queries";
import { queryView } from "@/lib/query-view.logic";

export type ChosenLibraryWork = { id: string; title: string };

const NO_WORKS: readonly ChosenLibraryWork[] = [];
const SEARCH_DELAY_MS = 200;

type LibraryWorkChoiceProps = {
  /** The field's id, so a label outside it can point at it. */
  id: string;
  organizationId: string;
  value: ChosenLibraryWork | null;
  onChange: (work: ChosenLibraryWork) => void;
};

/** One book of the whole library, found by the server as the title is typed. */
export const LibraryWorkChoice = ({
  id,
  organizationId,
  value,
  onChange,
}: LibraryWorkChoiceProps) => {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const searchLater = useDebouncedCallback(setSearch, SEARCH_DELAY_MS);
  const view = queryView(
    useQuery(libraryWorkChoicesOptions(organizationId, search)),
  );

  return (
    <Combobox<ChosenLibraryWork>
      // The server filters; Base UI would drop what it matched otherwise.
      filter={null}
      isItemEqualToValue={(item, selected) => item.id === selected.id}
      items={view.type === "items" ? view.items : NO_WORKS}
      itemToStringLabel={({ title }) => title}
      onInputValueChange={(typed) => {
        // The chosen title standing in the field is not a search for it.
        searchLater(typed === value?.title ? "" : typed.trim());
      }}
      onValueChange={(work) => {
        if (work !== null) {
          onChange(work);
        }
      }}
      value={value}
    >
      <ComboboxInput
        id={id}
        maxLength={LIBRARY_WORK_SEARCH_MAX_LENGTH}
        placeholder={t("internalLibrary.searchBooksPlaceholder")}
        triggerLabel={t("common.showOptions")}
      />
      <ComboboxPopup>
        <ComboboxList>
          {(work: ChosenLibraryWork) => (
            <ComboboxItem key={work.id} value={work}>
              <BidiText>{work.title}</BidiText>
            </ComboboxItem>
          )}
        </ComboboxList>
        {view.type === "pending" || view.type === "error" ? (
          <div className="p-3">
            <QueryViewFeedback
              message={t("common.unexpectedError")}
              view={view}
            />
          </div>
        ) : (
          <ComboboxEmpty>{t("internalLibrary.noMatchingBooks")}</ComboboxEmpty>
        )}
      </ComboboxPopup>
    </Combobox>
  );
};
