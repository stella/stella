import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { CheckIcon, XIcon } from "@stll/ui/icons";
import { SearchField } from "@stll/ui/search-field";
import { Separator } from "@stll/ui/separator";
import { TruncatedText } from "@stll/ui/truncated-text";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { useFormattingLocale } from "@/i18n/formatting-context";
import type { Workspace } from "@/lib/workspaces/types";

import { filterClientsBySearch } from "./matters-search.logic";

type ClientFilterPopoverProps = {
  value: string[] | undefined;
  onChange: (value: string[] | undefined) => void;
  workspaces: readonly Workspace[];
};

export const ClientFilterPopover = ({
  value,
  onChange,
  workspaces,
}: ClientFilterPopoverProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const [search, setSearch] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const query = toSearchQuery(search);

  const clients = (() => {
    const map = new Map<string, { id: string; displayName: string }>();
    for (const w of workspaces) {
      if (w.client) {
        map.set(w.client.id, w.client);
      }
    }
    const compareDisplayName = compareByLocale(locale);
    return [...map.values()].toSorted((a, b) =>
      compareDisplayName(a.displayName, b.displayName),
    );
  })();

  const filtered = filterClientsBySearch(clients, query);

  const selected: Set<string> = value ? new Set(value) : new Set();
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    onChange(next.size === 0 ? undefined : [...next]);
  };

  return (
    <div className="flex w-64 flex-col gap-1">
      <SearchField
        ref={field}
        aria-label={t("workspaces.filters.searchClients")}
        clearLabel={t("common.clearSearch")}
        onValueChange={setSearch}
        placeholder={t("workspaces.filters.searchClients")}
        size="sm"
        value={search}
      />
      <div className="max-h-64 overflow-y-auto">
        {filtered.length === 0 ? (
          <CollectionEmpty
            layout="row"
            search={{ query, field, onClear: () => setSearch("") }}
            filters={null}
            noRecords={t("workspaces.filters.noMatches")}
          />
        ) : (
          filtered.map((c) => {
            const active = selected.has(c.id);
            return (
              <Button
                aria-pressed={active}
                className="justify-between"
                key={c.id}
                onClick={() => toggle(c.id)}
                size="row"
                variant="ghost"
              >
                <TruncatedText render={<BidiText as="span" />}>
                  {c.displayName}
                </TruncatedText>
                {active && (
                  <CheckIcon className="text-primary size-3.5 shrink-0" />
                )}
              </Button>
            );
          })
        )}
      </div>
      {value && value.length > 0 && (
        <>
          <Separator className="my-1" />
          <Button
            className="w-full"
            onClick={() => onChange(undefined)}
            size="xs"
            variant="ghost"
          >
            <XIcon className="size-3.5" />
            {t("workspaces.filters.clear")}
          </Button>
        </>
      )}
    </div>
  );
};
