import { createElement, useState } from "react";
import type { ComponentProps } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { FolioUIComponents } from "@stll/folio-react";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { ColorPicker } from "@stll/ui/color-picker";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogPopupSurface,
  DialogPortal,
  DialogTitle,
} from "@stll/ui/dialog";
import { Input } from "@stll/ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { OutlineRail } from "@stll/ui/outline-rail";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { DatePickerPopover } from "@/components/date-picker-popover";
import { retainOutlinePageNumbers } from "@/components/docx/folio-outline-items.logic";
import { FolioPopupContext } from "@/components/docx/folio-popup-context";
import { useColorPickerText } from "@/hooks/use-color-picker-text";
import { useOutlineRailLabels } from "@/hooks/use-outline-rail-labels";

const LocalizedColorPicker = ({
  onClear,
  presets,
  ...props
}: ComponentProps<FolioUIComponents["ColorPicker"]>) => {
  const t = useTranslations();
  const text = useColorPickerText();

  // Folio passes its toolbar button as the native-button trigger, so the
  // picker renders it directly as the popover trigger.
  const picker = {
    ...props,
    presets: presets ?? text.presets,
  };
  return onClear === undefined
    ? createElement(ColorPicker, picker)
    : createElement(ColorPicker, {
        ...picker,
        clearLabel: t("common.colorPicker.noColor"),
        onClear,
      });
};

type FolioInputProps = ComponentProps<FolioUIComponents["Input"]>;

// Folio's contract admits every native input type; the design system routes
// file pickers through `FileInput`, so a file request here is a contract gap.
const FolioInput = ({ type, ...props }: FolioInputProps) => {
  if (type === "file") {
    return panic("folio requested an Input of type file; use FileInput");
  }
  return createElement(Input, { ...props, type });
};

// Folio reserves docked chrome on its outline host for both default and injected rails.
const FolioOutlineRail = ({
  items,
  ...props
}: ComponentProps<FolioUIComponents["OutlineRail"]>) => {
  const t = useTranslations();
  const labels = useOutlineRailLabels();
  const [prevItems, setPrevItems] = useState(items);
  const [shown, setShown] = useState(items);
  if (prevItems !== items) {
    setPrevItems(items);
    setShown(retainOutlinePageNumbers(shown, items));
  }
  return createElement(OutlineRail, {
    ...props,
    items: shown,
    labels,
    bottomInset: 0,
    formatMetaLabel: (page) => t("common.page", { page }),
  });
};

// A date in a document belongs to the person writing it.
const FolioDatePicker = (
  props: ComponentProps<FolioUIComponents["DatePickerPopover"]>,
) => createElement(DatePickerPopover, { ...props, day: "personal" });

type FolioButtonProps = ComponentProps<FolioUIComponents["Button"]>;

// A reason-gated folio Button is aria-disabled but keeps its presses: the
// press is how folio unlocks editing or reports the edit attempt. The design
// system shows the reason as the tooltip and accessible description, and
// `pressableWhenDisabled` lets the press through to folio's handlers.
// Both branches carry the `disabledReason` key: the design-system Button keeps
// its tooltip trigger mounted while that key exists, so the press that lifts
// the gate does not remount the focused DOM button.
const FolioButton = (props: FolioButtonProps) =>
  props.disabledReason === undefined
    ? createElement(Button, { ...props, disabledReason: undefined })
    : createElement(Button, {
        ...props,
        disabled: true,
        pressableWhenDisabled: true,
      });

// Folio opens its alignment popover from the toolbar's "More" menu, so the
// popover takes the menu's `popup` layer; on the default layer it painted
// behind its opener. Folio's `className` lays out the options, which the
// design-system popup wraps in its own viewport, so it goes on a wrapper
// around them.
const FolioPopoverPopup = ({
  className,
  children,
  ...props
}: ComponentProps<FolioUIComponents["Popover"]["Popup"]>) =>
  createElement(
    PopoverPopup,
    { ...props, layer: "popup", padding: "none" },
    createElement(
      FolioPopupContext,
      { value: true },
      createElement("div", { className }, children),
    ),
  );

/**
 * Chrome UI primitives injected into folio's `DocxEditor` so the editor keeps
 * the app's design system while folio itself stays UI-agnostic. The object
 * grows as folio decouples more primitives; render sites pass it once and need
 * no further edits when the contract expands.
 *
 * Folio models compound primitives (Dialog, Select, Menu, Popover) as
 * part-objects (`{ Root, Popup, … }`); the design system exports them as flat
 * named components, so each compound entry is a small adapter mapping the flat
 * exports onto the part shape.
 */
export const folioUIComponents: FolioUIComponents = {
  Button: FolioButton,
  Checkbox,
  Input: FolioInput,
  ColorPicker: LocalizedColorPicker,
  DatePickerPopover: FolioDatePicker,
  OutlineRail: FolioOutlineRail,
  Dialog: {
    Root: Dialog,
    Portal: DialogPortal,
    Backdrop: DialogBackdrop,
    Popup: DialogPopupSurface,
    Title: DialogTitle,
    Close: DialogClose,
  },
  Select: {
    Root: Select,
    Trigger: SelectTrigger,
    Value: SelectValue,
    Popup: SelectPopup,
    Item: SelectItem,
  },
  Menu: {
    Root: Menu,
    Trigger: MenuTrigger,
    Popup: MenuPopup,
    Item: MenuItem,
    CheckboxItem: MenuCheckboxItem,
    Group: MenuGroup,
    GroupLabel: MenuGroupLabel,
    Separator: MenuSeparator,
  },
  Popover: {
    Root: Popover,
    Trigger: PopoverTrigger,
    Popup: FolioPopoverPopup,
    Close: PopoverClose,
  },
};
