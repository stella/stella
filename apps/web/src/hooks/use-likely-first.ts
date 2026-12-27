import { useState } from "react";

import type { Combobox } from "@stll/ui/combobox";

import { likelyFirst } from "@/i18n/likely-first.logic";
import type { LikelyFirstOptions } from "@/i18n/likely-first.logic";

type ComboboxProps<T> = Parameters<typeof Combobox<T>>[0];

/**
 * A combobox over `likelyFirst`: `props` go on the `Combobox`, and `query` to
 * the `SearchFindsRest` in its popup. The name of the choice standing in the
 * input is no search, so opening the list shows the likely ones again.
 */
export const useLikelyFirst = <T>(
  options: Omit<LikelyFirstOptions<T>, "query">,
) => {
  const [query, setQuery] = useState("");
  return {
    query,
    props: {
      filter: null,
      items: likelyFirst({ ...options, query }),
      onInputValueChange: (value, { reason }) => {
        if (reason === "input-change") {
          setQuery(value);
        } else if (reason === "input-clear" || reason === "clear-press") {
          setQuery("");
        }
      },
      onOpenChangeComplete: (open) => {
        if (!open) {
          setQuery("");
        }
      },
    } satisfies Partial<ComboboxProps<T>>,
  };
};
