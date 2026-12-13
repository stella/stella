import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useTranslations } from "use-intl";

import type { DesktopMatter } from "@stll/api-contract/desktop-time-entries";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { ChevronDownIcon } from "@stll/ui/icons";
import { MatterPickerPopover } from "@stll/ui/matter-picker-popover";
import { TruncatedText } from "@stll/ui/truncated-text";

const SEARCH_DELAY_MS = 250;

type Search =
  | { type: "idle" }
  | { type: "failed"; query: string }
  | { type: "ready"; query: string; matters: DesktopMatter[] };

/** The matter a recording is filed under, or none. Opening it lists the
 *  matters worked on last; typing searches them all. */
export const TranscribeMatterPicker = ({
  matter,
  onChange,
}: {
  matter: DesktopMatter | null;
  onChange: (matter: DesktopMatter | null) => void;
}) => {
  const t = useTranslations("transcribe.matter");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<Search>({ type: "idle" });
  useExternalSyncEffect(() => {
    if (!open) {
      return undefined;
    }
    let disposed = false;
    const timer = setTimeout(
      () => {
        invoke<DesktopMatter[]>("transcribe_search_matters", { query })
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
      },
      query === "" ? 0 : SEARCH_DELAY_MS,
    );
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [query, open]);
  const answered = search.type !== "idle" && search.query === query;
  const failed = answered && search.type === "failed";
  const matters =
    answered && search.type === "ready" ? search.matters : undefined;
  const choose = (next: DesktopMatter | null) => {
    onChange(next);
    setOpen(false);
  };
  return (
    <MatterPickerPopover
      align="end"
      emptyLabel={t("noMatters")}
      errorLabel={t("failed")}
      failed={failed}
      matters={matters}
      noneOption={
        query === "" && matter !== null
          ? { label: t("none"), onSelect: () => choose(null) }
          : undefined
      }
      onChoose={choose}
      onOpenChange={setOpen}
      onQueryChange={setQuery}
      open={open}
      query={query}
      searchClearLabel={t("clearSearch")}
      searching={!answered}
      searchingLabel={t("searching")}
      searchPlaceholder={t("search")}
      trigger={
        <Button
          className="max-w-56 min-w-44 justify-between"
          size="sm"
          variant="outline"
        >
          <TruncatedText render={<bdi />}>
            {matter === null ? t("none") : matter.name}
          </TruncatedText>
          <ChevronDownIcon
            aria-hidden="true"
            className="text-muted-foreground"
          />
        </Button>
      }
    />
  );
};
