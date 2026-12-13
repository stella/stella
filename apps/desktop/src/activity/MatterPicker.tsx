import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useTranslations } from "use-intl";

import type {
  DesktopMatter,
  DesktopTimeEntryMatterCandidate,
} from "@stll/api-contract/desktop-time-entries";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { MatterPickerPopover } from "@stll/ui/matter-picker-popover";
import { TruncatedText } from "@stll/ui/truncated-text";

export const MatterPicker = ({
  candidates,
  onChoose,
  label,
  disabledReason,
}: {
  candidates: readonly DesktopTimeEntryMatterCandidate[];
  onChoose: (matter: DesktopMatter) => void;
  label: string;
  disabledReason?: string | undefined;
}) => {
  const t = useTranslations("activity");
  const disabled = disabledReason !== undefined;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<
    | { type: "idle" }
    | { type: "failed"; query: string }
    | { type: "ready"; query: string; matters: DesktopMatter[] }
  >({ type: "idle" });
  useExternalSyncEffect(() => {
    if (disabled || !open || !query.trim()) {
      return undefined;
    }
    let disposed = false;
    const timer = setTimeout(() => {
      invoke<DesktopMatter[]>("time_entry_search_matters", { query })
        .then((matters) => {
          if (!disposed) {
            setSearch({ type: "ready", query, matters });
          }
          return undefined;
        })
        .catch(() => {
          if (!disposed) {
            setSearch({ type: "failed", query });
          }
          return undefined;
        });
    }, 250);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [query, open, disabled]);
  const searching =
    query.trim().length > 0 &&
    (search.type === "idle" || search.query !== query);
  const failed = search.type === "failed" && search.query === query;
  let matters: readonly DesktopMatter[] = candidates;
  if (query.trim()) {
    matters =
      search.type === "ready" && search.query === query ? search.matters : [];
  }
  return (
    <MatterPickerPopover
      align="start"
      disabledReason={disabledReason}
      emptyLabel={t("noMatters")}
      errorLabel={t("errorMatterSearch")}
      failed={failed}
      matters={matters}
      onChoose={(matter) => {
        onChoose(matter);
        setOpen(false);
      }}
      onOpenChange={setOpen}
      onQueryChange={setQuery}
      open={open}
      query={query}
      searchClearLabel={t("clearMatterSearch")}
      searching={searching}
      searchingLabel={t("searchingMatters")}
      searchPlaceholder={t("searchMatters")}
      trigger={
        // A matter name can outrun the card; the trigger stays inside it.
        <Button
          className="max-w-full justify-start"
          disabled={disabled}
          disabledReason={disabledReason}
          size="sm"
          variant="outline"
        >
          <TruncatedText render={<bdi />}>{label}</TruncatedText>
        </Button>
      }
    />
  );
};
