import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { CheckIcon, ChevronDownIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  ITEM_TYPE_TRANSLATION_KEYS,
  LIST_ITEM_TYPES,
} from "./task-detail-constants";
import type { ListItemType } from "./task-detail-constants";

const isMainType = (type: ListItemType) => type === "task" || type === "event";
const mainTypes = LIST_ITEM_TYPES.filter(isMainType);
const otherTypes = LIST_ITEM_TYPES.filter((type) => !isMainType(type));

type ItemTypeSelectProps = {
  ariaLabel: string;
  placement: "form" | "inspector";
  value: ListItemType;
  onChange: (value: ListItemType) => void;
};

export const ItemTypeSelect = ({
  ariaLabel,
  placement,
  value,
  onChange,
}: ItemTypeSelectProps) => {
  const t = useTranslations();
  const choice = (type: ListItemType) => (
    <PopoverClose
      key={type}
      aria-pressed={value === type}
      onClick={() => onChange(type)}
      render={<Button variant="ghost" size="row" layout="wrap" />}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-start">
        <span className="font-medium">
          {t(ITEM_TYPE_TRANSLATION_KEYS[type])}
        </span>
        <span className="text-muted-foreground text-xs">
          {t(`common.itemTypeExamples.${type}`)}
        </span>
      </span>
      {value === type && <CheckIcon className="size-4 shrink-0" />}
    </PopoverClose>
  );
  const label = t(ITEM_TYPE_TRANSLATION_KEYS[value]);
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`${ariaLabel}, ${label}`}
        render={
          placement === "form" ? (
            <Button variant="outline" className="w-48 justify-between" />
          ) : (
            <Button variant="ghost" size="sm" className="-ms-2.5 min-w-0" />
          )
        }
      >
        <TruncatedText>{label}</TruncatedText>
        <ChevronDownIcon />
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        padding="xs"
        className="w-80"
        aria-label={ariaLabel}
      >
        {mainTypes.map(choice)}
        <Collapsible defaultOpen={otherTypes.some((type) => type === value)}>
          <CollapsibleTrigger
            render={<Button variant="ghost" size="row" className="group" />}
          >
            <ChevronDownIcon className="size-4 -rotate-90 group-data-[panel-open]:rotate-0" />
            {t("common.itemTypeMore")}
          </CollapsibleTrigger>
          <CollapsiblePanel>{otherTypes.map(choice)}</CollapsiblePanel>
        </Collapsible>
      </PopoverPopup>
    </Popover>
  );
};
