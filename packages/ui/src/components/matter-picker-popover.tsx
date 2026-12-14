import type { ReactElement } from "react";

import { Button } from "./button";
import { MatterOptionLabel } from "./matter-option-label";
import type { MatterOptionLabelMatter } from "./matter-option-label";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";
import { ScrollArea } from "./scroll-area";
import { SearchField } from "./search-field";

type MatterPickerPopoverProps<TMatter extends MatterOptionLabelMatter> = {
  align?: "start" | "end";
  disabledReason?: string | undefined;
  emptyLabel: string;
  errorLabel: string;
  failed: boolean;
  matters: readonly TMatter[] | undefined;
  noneOption?: { label: string; onSelect: () => void } | undefined;
  onChoose: (matter: TMatter) => void;
  onOpenChange: (open: boolean) => void;
  onQueryChange: (query: string) => void;
  open: boolean;
  query: string;
  searchClearLabel: string;
  searching: boolean;
  searchingLabel: string;
  searchPlaceholder: string;
  trigger: ReactElement;
};

/** Searchable matter popover shared across surfaces that supply their own
 *  matter list or async search. Every row renders through `MatterOptionLabel`. */
export const MatterPickerPopover = <TMatter extends MatterOptionLabelMatter>({
  align = "start",
  disabledReason,
  emptyLabel,
  errorLabel,
  failed,
  matters,
  noneOption,
  onChoose,
  onOpenChange,
  onQueryChange,
  open,
  query,
  searchClearLabel,
  searching,
  searchingLabel,
  searchPlaceholder,
  trigger,
}: MatterPickerPopoverProps<TMatter>) => {
  const disabled = disabledReason !== undefined;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!disabled || !next) {
          onOpenChange(next);
        }
      }}
    >
      <PopoverTrigger render={trigger} />
      <PopoverPopup align={align} className="w-80" side="bottom">
        <SearchField
          aria-label={searchPlaceholder}
          clearLabel={searchClearLabel}
          disabled={disabled}
          disabledReason={disabledReason}
          onValueChange={onQueryChange}
          placeholder={searchPlaceholder}
          value={query}
        />
        {failed ? (
          <p className="text-destructive text-xs" role="alert">
            {errorLabel}
          </p>
        ) : null}
        {searching ? (
          <p className="text-muted-foreground text-xs" role="status">
            {searchingLabel}
          </p>
        ) : null}
        <ScrollArea className="max-h-64">
          <div className="flex flex-col">
            {noneOption === undefined ? null : (
              <Button
                className="w-full justify-start"
                disabled={disabled}
                disabledReason={disabledReason}
                onClick={noneOption.onSelect}
                size="row"
                variant="ghost"
              >
                {noneOption.label}
              </Button>
            )}
            {matters?.map((option) => (
              <Button
                className="w-full justify-start"
                disabled={disabled}
                disabledReason={disabledReason}
                key={option.id}
                onClick={() => onChoose(option)}
                size="row"
                variant="ghost"
              >
                <MatterOptionLabel matter={option} />
              </Button>
            ))}
            {!searching && matters?.length === 0 ? (
              <p className="text-muted-foreground py-2 text-xs">{emptyLabel}</p>
            ) : null}
          </div>
        </ScrollArea>
      </PopoverPopup>
    </Popover>
  );
};
